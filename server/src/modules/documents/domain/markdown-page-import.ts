import type {
  DocumentBlock,
  DocumentChecklistItem,
  DocumentTableRow,
} from '@mukuroji/contracts'
import {
  DOCUMENT_MAX_BLOCK_COUNT,
  DOCUMENT_MAX_TABLE_COLUMNS,
  DOCUMENT_MAX_TABLE_ROWS,
  DOCUMENT_MAX_TEXT_LENGTH,
} from './document-limits'
import { MARKDOWN_BLOCK_BOUNDARY } from './document-content'

/** Most characters of Markdown one page write accepts. */
export const MARKDOWN_PAGE_IMPORT_MAX_LENGTH = 300_000

/** Why a Markdown text cannot become the body of one page. */
export type MarkdownPageImportErrorCode = 'too-large' | 'too-many-blocks' | 'block-too-long'

/** Page blocks converted from Markdown, or why the Markdown cannot become a page. */
export type MarkdownPageImportResult =
  | {
      /** Discriminator of a successful conversion. */
      ok: true
      /** Blocks of the page body with fresh IDs. */
      blocks: DocumentBlock[]
      /** Text of a single leading `#` heading that the body left out, as an export writes the title. */
      leadingTitle?: string
    }
  | {
      /** Discriminator of a failed conversion. */
      ok: false
      /** Why the Markdown cannot become a page. */
      code: MarkdownPageImportErrorCode
    }

/** Heading found by the line scan, before levels are normalized. */
type RawHeading = {
  /** Discriminator of a heading that still has its Markdown level. */
  type: 'raw-heading'
  /** Number of `#` characters in the source. */
  rawLevel: number
  /** Heading text without markers. */
  text: string
}

/**
 * Heading whose text holds Markdown, so it stays paragraph Markdown, found by the line scan before
 * levels are normalized. It takes part in level normalization so its level matches native headings.
 */
type RawMarkdownHeading = {
  /** Discriminator of a Markdown heading that still has its source level. */
  type: 'raw-markdown-heading'
  /** Number of `#` characters in the source. */
  rawLevel: number
  /** Heading text without markers, as Markdown. */
  text: string
}

/** Block found by the line scan, with heading levels not yet normalized. */
type ScannedBlock = DocumentBlock | RawHeading | RawMarkdownHeading

/** Opening line of a fenced code block at the start of a line. */
const FENCE_OPEN = /^(`{3,}|~{3,})(.*)$/u


/** Setext heading underline, which makes the paragraph line above it a heading. */
const SETEXT_UNDERLINE = /^ {0,3}(=+|-+)[ \t]*$/u

/** Thematic break, such as `---` or `* * *`, which is never the text of a Setext heading. */
const THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/u


/** Task-list item line at the start of a line. */
const TASK_ITEM = /^[-*+][ \t]+\[([ xX])\][ \t]+(.*)$/u

/**
 * One cell of a table delimiter row without alignment, such as `---`. A native table has no column
 * alignment, so a table with `:` alignment markers stays Markdown.
 */
const DELIMITER_CELL = /^-+$/u

/** Code-fence language identifiers the Documents store accepts. */
const SAFE_LANGUAGE = /^[A-Za-z0-9][A-Za-z0-9_+.-]{0,99}$/u

/**
 * Characters that make heading, checklist, or table text Markdown rather than plain text. Text
 * with any of them stays in a paragraph block, which is shown as Markdown, so nothing it shows
 * changes; native blocks show their text as written.
 */
const MARKDOWN_SYNTAX = /[\\`*_[\]<>&~|!#$]/u

/**
 * Start of a URL or email address that GFM shows as a link, which a native block shows as plain
 * text. Each part stops at the next `@`, so a line costs linear time.
 */
const AUTOLINK = /(?:https?:\/\/|www\.|[^\s@]@[^\s@]*\.)/iu

/**
 * Tells whether text shows differently as Markdown than as the plain text of a native block.
 *
 * @param text - Heading, checklist, or table text.
 * @returns Whether the text holds Markdown syntax or an autolink.
 */
function hasMarkdownSyntax(text: string): boolean {
  return MARKDOWN_SYNTAX.test(text) || AUTOLINK.test(text)
}

/**
 * Reads an ATX heading at the start of a line with linear scans.
 *
 * @param line - Source line, without indentation.
 * @returns The heading level and text without markers, or undefined when the line is not one.
 */
function parseAtxHeading(line: string): { level: number, text: string } | undefined {
  let level = 0
  while (level < line.length && line[level] === '#') level += 1
  if (level < 1 || level > 6) return undefined
  const after = line[level]
  if (after !== undefined && after !== ' ' && after !== '\t') return undefined
  const text = line.slice(level).trim()
  // A closing run of `#` after a space or tab is not part of the text.
  let end = text.length
  while (end > 0 && text[end - 1] === '#') end -= 1
  const closed = end < text.length && (end === 0 || text[end - 1] === ' ' || text[end - 1] === '\t')
  return { level, text: closed ? text.slice(0, end).trimEnd() : text }
}

/**
 * Converts Markdown into the body blocks of one Document page with a linear line scan.
 *
 * At the start of a line, a fenced code block becomes a code block (a `mermaid` fence a Mermaid
 * diagram), an ATX heading of plain text a heading, a run of plain task items a checklist, and a
 * pipe table of plain cells a table. Everything else, including lists, quotes, links, and the
 * blank lines between them, stays together as paragraph Markdown, which the page shows as
 * Markdown. Markdown with a reference or footnote definition, or with a raw HTML block, stays
 * whole in one paragraph, so every reference keeps its definition and an HTML block keeps its
 * contents.
 *
 * When the body starts with the only `#` heading, as Markdown a page exports does, that heading
 * (whatever Markdown its text holds) is left out and returned as `leadingTitle`, and `##` becomes level 1, so exported Markdown
 * written back keeps its heading levels. Otherwise levels are shifted so the shallowest heading
 * is level 1. Deeper headings stop at level 3.
 *
 * @param source - Markdown text.
 * @param createId - Returns a fresh ID with the given prefix.
 * @returns The page body, or why the Markdown cannot become a page.
 */
export function convertMarkdownToPageBlocks(
  source: string,
  createId: (prefix: string) => string,
): MarkdownPageImportResult {
  if (source.length > MARKDOWN_PAGE_IMPORT_MAX_LENGTH) return { ok: false, code: 'too-large' }
  const lines = source.replace(/^\uFEFF/u, '').split(/\r\n?|\n/u)
  const title = findLeadingTitle(lines)
  const bodyLines = title === undefined ? lines : lines.slice(title.next)
  // Only blank lines are trimmed, so the first line keeps indentation that makes it code.
  const bodyText = trimBlankLines(bodyLines).join('\n')
  // A reference or footnote definition resolves anywhere in the document, but each paragraph
  // block is shown on its own; such Markdown stays whole in one paragraph so every reference
  // keeps its definition. A raw HTML block is shown literally up to its end, so Markdown with one
  // stays whole too and nothing inside it becomes a native block.
  // A definition or HTML block may sit inside a list item or quote, so container markers are
  // removed first; a false match only keeps more Markdown together.
  const keepsWhole = linesOutsideFences(bodyText).some((line) => {
    if (isBlockBoundary(line)) return false
    const content = stripContainerMarkers(line)
    return REFERENCE_DEFINITION.test(content) || REFERENCE_LABEL_START.test(content) || HTML_BLOCK_START.test(content)
  }) || (
    // A code span may run across lines, and a `<!--` inside it opens no comment. When a line leaves
    // a backtick run unclosed, definitions are also looked for with comment delimiters read as text.
    hasUnclosedBacktickRun(bodyText) && linesOutsideFences(bodyText, false, true).some((line) => {
      if (isBlockBoundary(line)) return false
      const content = stripContainerMarkers(line)
      return REFERENCE_DEFINITION.test(content) || REFERENCE_LABEL_START.test(content)
    })
  )
  /** Keeps the whole body in one paragraph, which shows it as the Markdown it is. */
  const whole = (): MarkdownPageImportResult => {
    if (bodyText.length > DOCUMENT_MAX_TEXT_LENGTH) return { ok: false, code: 'block-too-long' }
    return {
      ok: true,
      blocks: [{ id: createId('paragraph'), type: 'paragraph', text: bodyText }],
      ...(title === undefined ? {} : { leadingTitle: title.text }),
    }
  }
  if (keepsWhole) return whole()
  const scanned = scanBlocks(bodyLines, createId)
  if (!scanned.ok) return scanned.code === 'keep-whole' ? whole() : { ok: false, code: scanned.code }
  const body = scanned.blocks
  const leadingTitle = title?.text
  const shallowest = leadingTitle !== undefined
    ? 2
    : body.reduce((lowest, block) => block.type === 'raw-heading' || block.type === 'raw-markdown-heading'
      ? Math.min(lowest, block.rawLevel)
      : lowest, 6)
  const blocks = body.map((block): DocumentBlock => {
    if (block.type === 'raw-heading') {
      return {
        id: createId('heading'),
        type: 'heading',
        level: toHeadingLevel(block.rawLevel - shallowest + 1),
        text: block.text,
      }
    }
    if (block.type === 'raw-markdown-heading') {
      // Written with as many `#` as an export writes for a native heading of the same level.
      const level = toHeadingLevel(block.rawLevel - shallowest + 1)
      return { id: createId('paragraph'), type: 'paragraph', text: `${'#'.repeat(level + 1)} ${block.text}` }
    }
    return block
  })
  // A heading, kept as a block or as a Markdown line, holds at most one block's text.
  if (blocks.some((block) => (block.type === 'heading' || block.type === 'paragraph') && block.text.length > DOCUMENT_MAX_TEXT_LENGTH)) {
    return { ok: false, code: 'block-too-long' }
  }
  if (blocks.length > DOCUMENT_MAX_BLOCK_COUNT) return { ok: false, code: 'too-many-blocks' }
  return { ok: true, blocks, ...(leadingTitle === undefined ? {} : { leadingTitle }) }
}

/**
 * Finds a title heading where an export writes it: the first non-blank line is a `#` heading and
 * no other line outside a fenced code block is one. The heading text may hold any Markdown, such
 * as the backslash escapes an export adds, because it is read as the title rather than as a block.
 *
 * @param lines - Source lines.
 * @returns The unescaped title and the line after it, or undefined when there is no such heading.
 */
function findLeadingTitle(lines: readonly string[]): { text: string, next: number } | undefined {
  const first = lines.findIndex((line) => line.trim() !== '')
  const match = first < 0 ? undefined : parseAtxHeading(lines[first] ?? '')
  const text = match?.text ?? ''
  if (match?.level !== 1 || text === '') return undefined
  // Another `#` heading, outside fenced code and HTML comments and indented by up to three
  // spaces, means the first one is not a title.
  const rest = linesOutsideFences(lines.slice(first + 1).join('\n'), true)
  if (rest.some((line) => parseAtxHeading(line.replace(/^ {0,3}/u, ''))?.level === 1)) return undefined
  return { text: text.replace(/\\([!-/:-@[-`{-~])/gu, '$1'), next: first + 1 }
}

/** Opening tag of a raw HTML block that ends at its closing tag rather than at a blank line. */
const HTML_RAW_BLOCK_START = /^ {0,3}<(pre|script|style|textarea)(?:[\s>]|$)/iu

/**
 * Start of a reference or footnote definition, such as `[docs]: https://example.com`. Its content
 * may start on the next line, so nothing after the colon is required; a false match only keeps
 * more Markdown together.
 */
const REFERENCE_DEFINITION = /^ {0,3}\[(?:[^\]\\]|\\.)+\]:/u

/**
 * A line that opens a bracketed label without closing it, which may start a reference definition
 * whose label goes on to the next line. A false match only keeps more Markdown together.
 */
const REFERENCE_LABEL_START = /^ {0,3}\[(?:[^\]\\]|\\.)*$/u

/**
 * Start of a raw HTML block, such as `<pre>`, `<div>`, `</p>`, `<?php`, or `<![CDATA[`. Its lines
 * up to its end are shown as one literal block, so nothing inside may become a native block; a
 * false match, such as a line that starts with inline HTML, only keeps more Markdown together.
 */
const HTML_BLOCK_START = /^ {0,3}<(?:[A-Za-z][A-Za-z0-9-]*|\/[A-Za-z]|[?!])/u

/**
 * Clamps a shifted heading level to the levels a page supports.
 *
 * @param level - Shifted level, 1 or more.
 * @returns Level 1, 2, or 3.
 */
function toHeadingLevel(level: number): 1 | 2 | 3 {
  if (level <= 1) return 1
  return level === 2 ? 2 : 3
}

/**
 * Splits Markdown lines into blocks, keeping heading levels raw.
 *
 * @param lines - Source lines without line terminators.
 * @param createId - ID factory.
 * @returns Scanned blocks, or a paragraph too long for one block.
 */
function scanBlocks(
  lines: readonly string[],
  createId: (prefix: string) => string,
): { ok: true, blocks: ScannedBlock[] } | { ok: false, code: 'block-too-long' | 'keep-whole' } {
  const blocks: ScannedBlock[] = []
  /** Lines of the paragraph Markdown that is still open. */
  let paragraph: string[] = []
  /** Whether a nested fence inside the open paragraph is still open, with its marker. */
  let paragraphFence: string | undefined
  /** Quotes and list items around the open paragraph fence. */
  let paragraphFenceContainer: FenceContainer = { quoted: false, column: 0 }
  let tooLong = false

  /** Ends the open paragraph Markdown, splitting it at blank lines when it is too long. */
  const flushParagraph = () => {
    paragraph = trimBlankLines(paragraph)
    if (paragraph.length > 0) {
      for (const text of splitLongParagraph(paragraph.join('\n'))) {
        if (text.length > DOCUMENT_MAX_TEXT_LENGTH) tooLong = true
        blocks.push({ id: createId('paragraph'), type: 'paragraph', text })
      }
    }
    paragraph = []
    paragraphFence = undefined
  }

  /**
   * Tells whether the line starts a new top-level block: at the start of the file, after a blank
   * line, or right after a block that is not paragraph Markdown. An indented line after paragraph
   * Markdown may continue a list item or quote there, so it stays in that paragraph.
   */
  const atBlockStart = (index: number) => {
    if (paragraph.length === 0) return true
    if (/^[ \t]/u.test(lines[index] ?? '')) return false
    return index === 0 || lines[index - 1]?.trim() === ''
  }

  /** Whether an HTML comment in the open paragraph is still open. */
  let paragraphComment = false
  /** Whether a Setext heading the scan cannot take apart needs the whole body kept together. */
  let keepWhole = false

  let index = 0
  while (index < lines.length) {
    const line = lines[index] ?? ''
    // Nothing inside an HTML comment is shown, so its lines stay in the paragraph Markdown.
    if (paragraphComment) {
      paragraph.push(line)
      paragraphComment = opensHtmlComment(line, true)
      index += 1
      continue
    }
    // An indented fence belongs to the list or quote around it, in the paragraph Markdown.
    // An unclosed fence ends with the quote or list item it opened in.
    if (paragraphFence !== undefined && leavesFenceContainer(line, paragraphFenceContainer)) paragraphFence = undefined
    if (paragraphFence !== undefined) {
      paragraph.push(line)
      if (closesNestedFence(line, paragraphFence, paragraphFenceContainer)) paragraphFence = undefined
      index += 1
      continue
    }
    // The definition an export writes between two blocks only keeps them apart, so it ends the
    // open paragraph and is dropped.
    // An export writes it after a blank line, so right after text it is that text's continuation.
    if (isBlockBoundary(line) && (index === 0 || (lines[index - 1] ?? '').trim() === '')) {
      flushParagraph()
      index += 1
      continue
    }
    const fence = FENCE_OPEN.exec(line)
    if (fence) {
      const marker = fence[1] ?? '```'
      const info = (fence[2] ?? '').trim()
      // A backtick fence whose info string has a backtick is not a fence.
      if (!(marker.startsWith('`') && info.includes('`'))) {
        flushParagraph()
        const code: string[] = []
        index += 1
        while (index < lines.length && !closesFence((lines[index] ?? '').replace(/^ {0,3}/u, ''), marker)) {
          code.push(lines[index] ?? '')
          index += 1
        }
        index += 1
        const source = code.join('\n')
        const language = info.split(/[ \t]/u)[0] ?? ''
        if (source.length > DOCUMENT_MAX_TEXT_LENGTH) tooLong = true
        blocks.push(language.toLowerCase() === 'mermaid'
          ? { id: createId('diagram'), type: 'diagram', format: 'mermaid', source }
          : {
              id: createId('code'),
              type: 'code',
              code: source,
              ...(SAFE_LANGUAGE.test(language) ? { language } : {}),
            })
        continue
      }
    }
    // A Setext underline makes the paragraph text above it a heading. A single plain line becomes a
    // heading block so its level is normalized with the others; any other text is kept whole with
    // the body, so the hierarchy does not change. A thematic break above is not paragraph text, so
    // the line is a thematic break too and stays Markdown.
    const underline = SETEXT_UNDERLINE.exec(line)
    if (underline && paragraph.length > 0 && index > 0 && (lines[index - 1] ?? '').trim() !== ''
      && !THEMATIC_BREAK.test(paragraph.at(-1) ?? '')) {
      const above = paragraph.at(-1) ?? ''
      const before = paragraph.at(-2)
      const plain = !/^(?: {4}|\t)/u.test(above) && stripContainerMarkers(above) === above.trimStart()
      if ((before === undefined || before.trim() === '') && plain) {
        paragraph.pop()
        flushParagraph()
        const text = above.trim()
        const rawLevel = underline[1]?.startsWith('=') ? 1 : 2
        blocks.push(hasMarkdownSyntax(text)
          ? { type: 'raw-markdown-heading', rawLevel, text }
          : { type: 'raw-heading', rawLevel, text })
        index += 1
        continue
      }
      keepWhole = true
    }
    // A heading may be indented by up to three spaces. After paragraph Markdown such a line may
    // belong to a list item there, so the body is kept whole to keep the hierarchy.
    const indentedHeading = /^ {1,3}#/u.test(line)
    const heading = indentedHeading && paragraph.length > 0 ? undefined : parseAtxHeading(line.replace(/^ {1,3}/u, ''))
    if (indentedHeading && paragraph.length > 0 && parseAtxHeading(line.trimStart()) !== undefined) keepWhole = true
    if (heading) {
      const text = heading.text
      if (text !== '') {
        // A heading always ends the paragraph before it, so it can stand as its own block. One
        // whose text holds Markdown stays Markdown but still takes part in level normalization.
        flushParagraph()
        const rawLevel = heading.level
        blocks.push(hasMarkdownSyntax(text)
          ? { type: 'raw-markdown-heading', rawLevel, text }
          : { type: 'raw-heading', rawLevel, text })
        index += 1
        continue
      }
    }
    if (atBlockStart(index)) {
      // An item after a blank line continues a list of the open paragraph that has the same bullet,
      // so it cannot start a checklist of its own.
      const isTask = TASK_ITEM.test(line)
      const lastText = isTask ? lastTopLevelLine(paragraph) : undefined
      const continuesList = lastText !== undefined && /^[-*+][ \t]/u.test(lastText) && lastText[0] === line[0]
      const checklist = !isTask || continuesList ? undefined : readChecklist(lines, index, createId)
      if (checklist) {
        flushParagraph()
        blocks.push(checklist.block)
        index = checklist.next
        continue
      }
      const table = readTable(lines, index, createId)
      if (table) {
        flushParagraph()
        blocks.push(table.block)
        index = table.next
        continue
      }
    }
    const nestedFence = /^[ \t>*+\-\d.)]+?(`{3,}|~{3,})/u.exec(line)
    if (nestedFence?.[1] !== undefined) {
      paragraphFence = nestedFence[1]
      paragraphFenceContainer = readFenceContainer(line)
    }
    paragraphComment = opensHtmlComment(line, false)
    paragraph.push(line)
    index += 1
  }
  flushParagraph()
  if (keepWhole) return { ok: false, code: 'keep-whole' }
  return tooLong ? { ok: false, code: 'block-too-long' } : { ok: true, blocks }
}

/**
 * Tells whether a line is the definition an export writes between two blocks that Markdown would
 * otherwise read as one.
 *
 * @param line - Source line.
 * @returns Whether the line is that block boundary.
 */
function isBlockBoundary(line: string): boolean {
  // Only an unindented line is the boundary an export writes; an indented one is code or list text.
  return line.trimEnd() === MARKDOWN_BLOCK_BOUNDARY
}

/**
 * Drops the blank lines at the start and end of a run of lines in one pass, so many blank lines
 * cost linear time.
 *
 * @param lines - Source lines.
 * @returns The lines from the first to the last line that is not blank.
 */
function trimBlankLines(lines: readonly string[]): string[] {
  const blank = (line: string | undefined) => line === undefined || /^[ \t]*$/u.test(line)
  let start = 0
  while (start < lines.length && blank(lines[start])) start += 1
  let end = lines.length
  while (end > start && blank(lines[end - 1])) end -= 1
  return lines.slice(start, end)
}

/**
 * Tells whether an HTML comment is still open after a line.
 *
 * @param line - Source line.
 * @param open - Whether a comment was open before the line.
 * @returns Whether a comment is open after the line.
 */
function opensHtmlComment(line: string, open: boolean): boolean {
  return removeHtmlComments(line, open).open
}

/**
 * Reads the marker of a line that opens a fenced code block. A backtick fence whose info string
 * holds a backtick is not a fence.
 *
 * @param content - Line without indentation or container markers.
 * @returns The fence marker, or undefined when the line opens no fence.
 */
function readFenceOpening(content: string): string | undefined {
  const open = FENCE_OPEN.exec(content)
  const marker = open?.[1]
  if (marker === undefined || (marker.startsWith('`') && (open?.[2] ?? '').includes('`'))) return undefined
  return marker
}

/** Lists and quotes around a fence, which decide where it closes or ends. */
interface FenceContainer {
  /** Whether the fence opened inside a quote, so a line without a quote marker ends it. */
  quoted: boolean
  /**
   * List content column, counted after quote markers. A non-blank line indented less ends the
   * list item and the fence with it; infinite when the opening line was not taken apart.
   */
  column: number
}

/**
 * Reads the quotes and list items in front of a line that opens a fence, in one linear pass.
 *
 * @param line - Line that opens the fence.
 * @returns The fence's container.
 */
function readFenceContainer(line: string): FenceContainer {
  let position = 0
  let column = 0
  let quoted = false
  for (;;) {
    let next = position
    while (line[next] === ' ' || line[next] === '\t') next += 1
    const character = line[next] ?? ''
    if (character === '>') {
      quoted = true
      column = 0
      position = next + 1
      if (line[position] === ' ' || line[position] === '\t') position += 1
      continue
    }
    let marker = next
    if (character === '*' || character === '+' || character === '-') {
      marker += 1
    } else {
      while (marker < line.length && /\d/u.test(line[marker] ?? '')) marker += 1
      if (marker === next || (line[marker] !== '.' && line[marker] !== ')')) break
      marker += 1
    }
    if (line[marker] !== ' ' && line[marker] !== '\t') break
    let content = marker
    while (line[content] === ' ' || line[content] === '\t') content += 1
    column += content - position
    position = content
  }
  if (!/^ {0,3}(?:`{3}|~{3})/u.test(line.slice(position))) return { quoted, column: Number.POSITIVE_INFINITY }
  return { quoted, column }
}

/**
 * Removes the quote markers in front of a line in one linear pass.
 *
 * @param line - Source line.
 * @returns The line after its quote markers.
 */
function stripQuoteMarkers(line: string): string {
  let position = 0
  for (;;) {
    let next = position
    while (line[next] === ' ' || line[next] === '\t') next += 1
    if (line[next] !== '>') return line.slice(position)
    position = next + 1
    if (line[position] === ' ' || line[position] === '\t') position += 1
  }
}

/**
 * Tells whether a line ends the quote or list item a fence opened in, which ends an unclosed fence
 * too. A false answer only keeps more lines inside the fence.
 *
 * @param line - Source line.
 * @param container - The fence's container.
 * @returns Whether the line is outside the container.
 */
function leavesFenceContainer(line: string, container: FenceContainer): boolean {
  if (container.quoted && !/^ {0,3}>/u.test(line)) return true
  const content = stripQuoteMarkers(line)
  if (content.trim() === '' || !Number.isFinite(container.column) || container.column === 0) return false
  const indent = /^ */u.exec(content)?.[0].length ?? 0
  return indent < container.column
}

/**
 * Tells whether a line closes a fence that may sit in a list or quote: after quote markers, it is
 * indented at most three spaces past the list content column. Deeper lines are code inside it.
 *
 * @param line - Source line.
 * @param marker - Opening fence marker.
 * @param container - The fence's container.
 * @returns Whether the line closes the fence.
 */
function closesNestedFence(line: string, marker: string, container: FenceContainer): boolean {
  const unquoted = stripQuoteMarkers(line)
  const indent = /^ */u.exec(unquoted)?.[0].length ?? 0
  return indent <= container.column + 3 && closesFence(unquoted.slice(indent), marker)
}

/**
 * Tells whether a line closes a fenced code block.
 *
 * @param line - Line to check.
 * @param marker - Opening fence marker.
 * @returns Whether the line is a closing fence of at least the marker's length.
 */
function closesFence(line: string, marker: string): boolean {
  const trimmed = line.trimEnd()
  const character = marker[0] ?? '`'
  return trimmed.length >= marker.length && [...trimmed].every((value) => value === character)
}

/**
 * Splits paragraph Markdown longer than one block holds at blank lines outside code fences. A part
 * that still does not fit is left whole, so the caller refuses it.
 *
 * @param text - Paragraph Markdown.
 * @returns Parts of at most one block's length where blank lines allow it.
 */
function splitLongParagraph(text: string): string[] {
  if (text.length <= DOCUMENT_MAX_TEXT_LENGTH) return [text]
  const parts: string[] = []
  let current = ''
  for (const section of joinListSections(splitAtBlankLinesOutsideFences(text))) {
    const joined = current === '' ? section : `${current}\n\n${section}`
    if (joined.length <= DOCUMENT_MAX_TEXT_LENGTH) {
      current = joined
      continue
    }
    if (current !== '') parts.push(current)
    current = section
  }
  if (current !== '') parts.push(current)
  return parts
}

/** List item marker at the start of a section. */
const LIST_ITEM_START = /^(?:[*+-]|\d{1,9}[.)])[ \t]/u

/**
 * Joins a section that starts with a list item to the section before it when that one ends inside
 * a list, so a split never makes two lists that number or space their items differently from the
 * one written. The list before may start in the middle of its section, after other text.
 *
 * @param sections - Sections split at blank lines.
 * @returns Sections with each list in one piece.
 */
function joinListSections(sections: readonly string[]): string[] {
  const joined: string[] = []
  let previousEndsInList = false
  for (const section of sections) {
    const previous = joined.at(-1)
    if (LIST_ITEM_START.test(section) && previousEndsInList && previous !== undefined) {
      joined[joined.length - 1] = `${previous}\n\n${section}`
    } else {
      joined.push(section)
    }
    previousEndsInList = endsInList(section)
  }
  return joined
}

/**
 * Unindented line that can interrupt a list item's paragraph and so ends the list: a heading, a
 * block quote, or an HTML block of CommonMark types 1 to 6. A thematic break is matched with
 * `THEMATIC_BREAK`. Other lines, such as table rows, `*-*`, `<3`, `<span>` or a reference
 * definition, are lazy continuation text of the list item, as the renderer reads them.
 */
const LIST_INTERRUPTING_BLOCK_START = new RegExp(
  '^(?:#{1,6}(?:[ \\t]|$)|>|<(?:script|pre|style|textarea)(?:[\\s>]|$)|<!--|<\\?|<![A-Za-z]|<!\\[CDATA\\[|'
    + '</?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|'
    + 'fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|'
    + 'menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)'
    + '(?:[ \\t>]|/>|$))',
  'iu',
)

/**
 * Tells whether a section, which holds no blank line outside fenced code, ends inside a list: its
 * last unindented block is a list item, followed only by indented or lazy continuation lines.
 *
 * @param section - One section of paragraph Markdown.
 * @returns Whether a list item is open at the end of the section.
 */
function endsInList(section: string): boolean {
  let inList = false
  // Column where the open list item's content starts; a line indented this far is inside it.
  let contentColumn = 0
  // Whether the previous line is paragraph text, which only some list items may interrupt.
  let paragraphOpen = false
  let fence: string | undefined
  let container: FenceContainer = { quoted: false, column: 0 }
  for (const line of section.split('\n')) {
    // Fences are tracked as the blank-line split tracks them, indented openers and closers included.
    if (fence !== undefined && leavesFenceContainer(line, container)) fence = undefined
    if (fence !== undefined) {
      if (closesNestedFence(line, fence, container)) {
        fence = undefined
        paragraphOpen = false
      }
      continue
    }
    const indent = leadingColumns(line)
    const insideItem: boolean = inList && indent >= contentColumn
    const content = line.trimStart()
    const marker: ListMarker | undefined = indent < 4 && !insideItem ? readListMarker(content) : undefined
    const startsItem: boolean = marker !== undefined && (inList || !paragraphOpen || marker.canInterruptParagraph)
    const open = readFenceOpening(fenceContent(line))
    if (open !== undefined) {
      fence = open
      container = readFenceContainer(line)
      paragraphOpen = false
      // A fence inside the open item, or indented as code, leaves the list as it is. Any other fence
      // starts a list item when a list marker opens its line, and ends the list otherwise.
      if (insideItem || indent >= 4) continue
      inList = startsItem
      if (marker !== undefined) contentColumn = indent + marker.contentOffset
      continue
    }
    // A line inside the item, or indented as code, cannot end the list: it is item content, lazy
    // continuation text, or code.
    if (insideItem || indent >= 4) {
      paragraphOpen = true
      continue
    }
    if (LIST_INTERRUPTING_BLOCK_START.test(content) || THEMATIC_BREAK.test(content)) {
      inList = false
      paragraphOpen = false
    } else if (startsItem && marker !== undefined) {
      inList = true
      contentColumn = indent + marker.contentOffset
      paragraphOpen = true
    } else {
      paragraphOpen = true
    }
  }
  return inList
}

/** A list marker that opens a line, as CommonMark reads it. */
interface ListMarker {
  /** Columns from the marker's first character to the item's content. */
  contentOffset: number
  /** Whether this item may interrupt a paragraph: it has content and, if ordered, starts at 1. */
  canInterruptParagraph: boolean
}

/** List marker with the spaces after it and the rest of the line. */
const LIST_MARKER = /^(?:[*+-]|(\d{1,9})[.)])([ \t]+)(.*)$/u

/**
 * Reads the list marker that opens a line's content, if any.
 *
 * @param content - Line content with its indentation removed.
 * @returns The marker, or undefined when the content does not start a list item.
 */
function readListMarker(content: string): ListMarker | undefined {
  const match = LIST_MARKER.exec(content)
  if (match === null) return undefined
  const start = match[1]
  const markerWidth = content.length - (match[2] ?? '').length - (match[3] ?? '').length
  const spaces = leadingColumns(match[2] ?? '', markerWidth) - markerWidth
  const empty = (match[3] ?? '').trim() === ''
  return {
    // Five or more spaces after the marker make indented code, whose content starts one column in.
    contentOffset: markerWidth + (spaces > 4 || empty ? 1 : spaces),
    canInterruptParagraph: !empty && (start === undefined || Number(start) === 1),
  }
}

/**
 * Counts the columns of a line's leading spaces and tabs, a tab moving to the next multiple of 4.
 *
 * @param line - Source line.
 * @param startColumn - Column the line starts at.
 * @returns The column of the line's first other character.
 */
function leadingColumns(line: string, startColumn = 0): number {
  let column = startColumn
  for (const character of line) {
    if (character === ' ') column += 1
    else if (character === '\t') column += 4 - (column % 4)
    else break
  }
  return column
}

/**
 * Returns the lines of paragraph Markdown that are outside fenced code (including fences nested
 * in lists or quotes) and outside HTML comments, so text that is not shown as Markdown is never
 * read as Markdown. With `skipHtmlBlocks`, the lines of raw HTML blocks are left out too, in the
 * same pass, so a fence line inside `<pre>` opens no fence and a `<pre>` line inside a fence
 * opens no HTML block.
 *
 * @param text - Paragraph Markdown.
 * @param skipHtmlBlocks - Whether to leave out raw HTML blocks, start line included.
 * @param keepComments - Whether to read HTML comment delimiters as text, keeping commented lines.
 * @returns Lines outside fenced code, in order.
 */
function linesOutsideFences(text: string, skipHtmlBlocks = false, keepComments = false): string[] {
  const lines: string[] = []
  let fence: string | undefined
  let container: FenceContainer = { quoted: false, column: 0 }
  let comment = false
  /** Closing tag of the open raw HTML block. */
  let html: string | undefined
  for (const line of text.split('\n')) {
    if (html !== undefined) {
      if (line.toLowerCase().includes(html)) html = undefined
      continue
    }
    if (!comment && fence !== undefined && leavesFenceContainer(line, container)) fence = undefined
    if (!comment && fence !== undefined) {
      if (closesNestedFence(line, fence, container)) fence = undefined
      continue
    }
    const open = comment ? undefined : readFenceOpening(fenceContent(line))
    if (open !== undefined) {
      fence = open
      container = readFenceContainer(line)
      continue
    }
    if (skipHtmlBlocks && !comment) {
      // Only raw HTML blocks are left out. Another tag may be inline HTML, after which a heading is
      // still a heading, so such lines are read as Markdown; a heading that is in fact HTML only
      // keeps the first heading in the body.
      const raw = HTML_RAW_BLOCK_START.exec(line)
      if (raw !== null) {
        const closing = `</${(raw[1] ?? '').toLowerCase()}>`
        // A raw block whose closing tag is on its first line ends there.
        if (!line.toLowerCase().includes(closing)) html = closing
        continue
      }
    }
    const visible: { text: string, open: boolean } = keepComments ? { text: line, open: false } : removeHtmlComments(line, comment)
    comment = visible.open
    if (visible.text.trim() !== '' || line.trim() === '') lines.push(visible.text)
  }
  return lines
}

/**
 * Finds the last line of a paragraph that starts a block at the top level, skipping blank lines,
 * indented continuation lines, and lazy continuation lines that follow a non-blank line.
 *
 * @param paragraph - Lines of the open paragraph.
 * @returns The last top-level block line, or undefined when there is none.
 */
function lastTopLevelLine(paragraph: string[]): string | undefined {
  for (let position = paragraph.length - 1; position >= 0; position -= 1) {
    const text = paragraph[position] ?? ''
    if (text.trim() === '' || /^[ \t]/u.test(text)) continue
    const previous = paragraph[position - 1]
    const lazy = previous !== undefined && previous.trim() !== '' && !/^[-*+][ \t]/u.test(text)
    if (!lazy) return text
  }
  return undefined
}

/**
 * Removes the parts of a line inside HTML comments. A `<!--` inside an inline code span or after a
 * backslash is text, so it opens no comment.
 *
 * @param line - Source line.
 * @param open - Whether a comment was open before the line.
 * @returns The text outside comments and whether a comment is open after the line.
 */
function removeHtmlComments(line: string, open: boolean): { text: string, open: boolean } {
  let inside = open
  let text = ''
  let position = 0
  /** Backtick run lengths with no closing run later in the line. */
  const unclosedRuns = new Set<number>()
  while (position < line.length) {
    if (inside) {
      const close = line.indexOf('-->', position)
      if (close < 0) break
      position = close + 3
      inside = false
      continue
    }
    const character = line[position]
    if (character === '\\') {
      text += line.slice(position, position + 2)
      position += 2
      continue
    }
    if (character === '`') {
      let runEnd = position
      while (line[runEnd] === '`') runEnd += 1
      const length = runEnd - position
      const close = unclosedRuns.has(length) ? -1 : findBacktickRun(line, runEnd, length)
      if (close < 0) unclosedRuns.add(length)
      const spanEnd = close < 0 ? runEnd : close + length
      text += line.slice(position, spanEnd)
      position = spanEnd
      continue
    }
    if (line.startsWith('<!--', position)) {
      position += 4
      inside = true
      continue
    }
    text += character ?? ''
    position += 1
  }
  return { text, open: inside }
}

/**
 * Tells whether a line of the text has a backtick run that no run of the same length closes later
 * on that line, so a code span may continue on the next line.
 *
 * @param text - Markdown text.
 * @returns Whether any line leaves a backtick run unclosed.
 */
function hasUnclosedBacktickRun(text: string): boolean {
  return text.split('\n').some((line) => {
    let position = 0
    while (position < line.length) {
      const character = line[position]
      if (character === '\\') {
        position += 2
        continue
      }
      if (character !== '`') {
        position += 1
        continue
      }
      let runEnd = position
      while (line[runEnd] === '`') runEnd += 1
      const length = runEnd - position
      const close = findBacktickRun(line, runEnd, length)
      if (close < 0) return true
      position = close + length
    }
    return false
  })
}

/**
 * Finds a run of exactly `length` backticks, which closes an inline code span.
 *
 * @param line - Source line.
 * @param from - Position to search from.
 * @param length - Length of the opening run.
 * @returns The start of the closing run, or -1 when there is none.
 */
function findBacktickRun(line: string, from: number, length: number): number {
  let position = from
  while (position < line.length) {
    const start = line.indexOf('`', position)
    if (start < 0) return -1
    let end = start
    while (line[end] === '`') end += 1
    if (end - start === length) return start
    position = end
  }
  return -1
}

/**
 * Removes the indentation, quote markers, and list marker in front of a line's content.
 *
 * @param line - Source line.
 * @returns The line's content.
 */
function stripContainerMarkers(line: string): string {
  return line.replace(/^[ \t>]*(?:(?:[*+-]|\d+[.)])[ \t]+)?/u, '')
}

/**
 * Returns the part of a line that may open or close a fenced code block. A line indented by four
 * spaces or a tab is indented code, so it is returned as it is and opens no fence.
 *
 * @param line - Source line.
 * @returns The line's content without container markers, or the indented code line.
 */
function fenceContent(line: string): string {
  if (/^(?: {4}|\t)/u.test(line)) return line
  return stripContainerMarkers(line)
}

/**
 * Splits paragraph Markdown into sections at blank lines that are outside fenced code, including
 * fences nested in lists or quotes, and that are followed by an unindented line, so no section
 * starts inside a code block or a list item.
 *
 * @param text - Paragraph Markdown.
 * @returns Sections in order, without the blank lines between them.
 */
function splitAtBlankLinesOutsideFences(text: string): string[] {
  const sections: string[] = []
  let lines: string[] = []
  let fence: string | undefined
  let container: FenceContainer = { quoted: false, column: 0 }
  let comment = false
  for (const line of text.split('\n')) {
    if (!comment && fence !== undefined && leavesFenceContainer(line, container)) fence = undefined
    if (comment) {
      comment = opensHtmlComment(line, true)
    } else if (fence !== undefined) {
      if (closesNestedFence(line, fence, container)) fence = undefined
    } else if (line.trim() === '') {
      if (lines.length > 0) sections.push(lines.join('\n'))
      lines = []
      continue
    } else {
      const open = readFenceOpening(fenceContent(line))
      if (open !== undefined) {
        fence = open
        container = readFenceContainer(line)
      } else {
        comment = opensHtmlComment(line, false)
      }
    }
    lines.push(line)
  }
  if (lines.length > 0) sections.push(lines.join('\n'))
  // An indented section continues the list item or code before it, so it is never split off.
  const merged: string[] = []
  for (const section of sections) {
    const previous = merged.at(-1)
    if (previous !== undefined && /^[ \t]/u.test(section)) merged[merged.length - 1] = `${previous}\n\n${section}`
    else merged.push(section)
  }
  return merged
}

/**
 * Reads a run of plain task items that makes up one whole top-level block.
 *
 * @param lines - Source lines.
 * @param start - First line of the block.
 * @param createId - ID factory.
 * @returns The checklist and the line after it, or undefined when the block is not one.
 */
function readChecklist(
  lines: readonly string[],
  start: number,
  createId: (prefix: string) => string,
): { block: DocumentBlock, next: number } | undefined {
  const items: DocumentChecklistItem[] = []
  const bullet = (lines[start] ?? '')[0]
  let index = start
  for (;;) {
    while (index < lines.length && (lines[index] ?? '').trim() !== '') {
      const match = TASK_ITEM.exec(lines[index] ?? '')
      const text = match?.[2]?.trim() ?? ''
      if (!match || text === '' || hasMarkdownSyntax(text)) return undefined
      items.push({ id: createId('item'), text, checked: match[1] !== ' ' })
      index += 1
    }
    if (items.length === 0) return undefined
    let after = index
    while (after < lines.length && (lines[after] ?? '').trim() === '') after += 1
    const next = lines[after] ?? ''
    // An indented line after the run continues its last item, which a checklist cannot hold.
    if (/^[ \t]/u.test(next)) return undefined
    // An item with the same bullet after blank lines belongs to the same list: the list is a
    // checklist only when every item in it is a plain task.
    if (after === index || next[0] !== bullet || !/^[-*+][ \t]/u.test(next)) break
    index = after
  }
  return { block: { id: createId('checklist'), type: 'checklist', items }, next: index }
}

/**
 * Reads a pipe table of plain cells that makes up one whole top-level block.
 *
 * @param lines - Source lines.
 * @param start - Header line of the table.
 * @param createId - ID factory.
 * @returns The table and the line after it, or undefined when the block is not one.
 */
function readTable(
  lines: readonly string[],
  start: number,
  createId: (prefix: string) => string,
): { block: DocumentBlock, next: number } | undefined {
  const header = splitTableRow(lines[start] ?? '')
  const delimiter = splitTableRow(lines[start + 1] ?? '')
  if (
    header === undefined || delimiter === undefined ||
    header.length === 0 || header.length > DOCUMENT_MAX_TABLE_COLUMNS ||
    delimiter.length !== header.length || !delimiter.every((cell) => DELIMITER_CELL.test(cell))
  ) {
    return undefined
  }
  const rows: DocumentTableRow[] = []
  let index = start + 2
  while (index < lines.length && (lines[index] ?? '').trim() !== '') {
    const cells = splitTableRow(lines[index] ?? '')
    if (cells === undefined || cells.length !== header.length) return undefined
    rows.push({ id: createId('row'), cells: cells.map((text) => ({ id: createId('cell'), text })) })
    index += 1
  }
  if (rows.length > DOCUMENT_MAX_TABLE_ROWS) return undefined
  if ([...header, ...rows.flatMap((row) => row.cells.map((cell) => cell.text))].some((text) => hasMarkdownSyntax(text))) {
    return undefined
  }
  return { block: { id: createId('table'), type: 'table', columns: header, rows }, next: index }
}

/**
 * Splits one pipe table line into trimmed cells. A line counts only when it starts and ends with
 * a pipe and is not indented as code, so ordinary text with a pipe is never read as a table.
 *
 * @param line - Source line.
 * @returns The cells, or undefined when the line is not a pipe table row.
 */
function splitTableRow(line: string): string[] | undefined {
  // Four spaces or a tab of indentation make an indented code block, not a table.
  if (/^(?: {4}|\t)/u.test(line)) return undefined
  const trimmed = line.trim()
  if (trimmed.length < 2 || !trimmed.startsWith('|') || !trimmed.endsWith('|') || trimmed.includes('\\|')) {
    return undefined
  }
  return trimmed.slice(1, -1).split('|').map((cell) => cell.trim())
}
