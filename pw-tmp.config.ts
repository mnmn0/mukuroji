import base from './playwright.config'
export default { ...base, retries: 0, projects: (base.projects ?? []).map((p) => ({ ...p, use: { ...p.use, launchOptions: { executablePath: '/opt/pw-browsers/chromium' } } })) }
