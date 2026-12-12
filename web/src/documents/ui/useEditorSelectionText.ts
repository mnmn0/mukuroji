import { useEffect, useRef } from 'react'

/** Selector of the Document editor root the selection must be inside. */
const EDITOR_SELECTOR = '[data-testid="document-editor"]'

/**
 * Finds the Document editor root a selection end is inside.
 *
 * @param node - Anchor or focus node of the selection.
 * @returns The editor root element, or null when the node is outside every editor.
 */
function editorRootOf(node: Node | null | undefined) {
  const element = node instanceof Element ? node : node?.parentElement
  return element?.closest(EDITOR_SELECTOR) ?? null
}

/**
 * Reads the text selected inside the Document editor, from a text field or from rendered text.
 *
 * @returns Selected text, or an empty string when nothing in the editor is selected.
 */
function readEditorSelection(): string | undefined {
  const active = document.activeElement
  if (active?.closest(EDITOR_SELECTOR)) {
    if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) {
      return active.value.slice(active.selectionStart ?? 0, active.selectionEnd ?? 0)
    }
  }
  const selection = window.getSelection()
  const anchorRoot = editorRootOf(selection?.anchorNode)
  if (anchorRoot) {
    // A selection dragged out of the editor also covers text outside it, so it is not taken.
    return editorRootOf(selection?.focusNode) === anchorRoot ? selection?.toString() ?? '' : ''
  }
  // Focus moved outside the editor, such as to the button that reads the selection: keep the
  // last selection, unless other text outside the editor is now selected.
  return selection && !selection.isCollapsed ? '' : undefined
}

/**
 * Remembers the last text selected in the Document editor, so an action outside the editor can
 * use it after focus has moved to that action's button.
 *
 * @param documentId - Open Document; the selection is forgotten when it changes.
 * @returns A function that takes the remembered selection, trimmed, or undefined when none. It is
 *   taken once, so an action used again without a new selection does not reuse the old text.
 */
export function useEditorSelectionText(documentId: string | undefined) {
  const selected = useRef('')
  useEffect(() => {
    selected.current = ''
    const update = () => {
      const text = readEditorSelection()
      if (text !== undefined) selected.current = text
    }
    // Text fields report their selection through `selectionchange` in some browsers and only
    // through `select`, `mouseup`, and `keyup` in others.
    const events = ['selectionchange', 'select', 'mouseup', 'keyup'] as const
    for (const event of events) document.addEventListener(event, update, true)
    return () => {
      for (const event of events) document.removeEventListener(event, update, true)
    }
  }, [documentId])
  return () => {
    const text = selected.current.trim()
    selected.current = ''
    return text || undefined
  }
}
