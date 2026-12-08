import fs from 'node:fs'
import path from 'node:path'

const app = fs.readFileSync(path.resolve(process.cwd(), 'apps/web/src/App.tsx'), 'utf8')
const css = fs.readFileSync(path.resolve(process.cwd(), 'apps/web/src/App.css'), 'utf8')

describe('Slice 4 collaborative document workspace', () => {
  test('provides accessible document navigation and selected-document state', () => {
    expect(app).toContain('aria-label="Document navigation"')
    expect(app).toContain('aria-pressed={activeYjsDocumentId === document.id}')
    expect(app).toContain('Select a document to begin')
    expect(app).toContain('Create your first document')
  })

  test('continues to use the existing Yjs session for editing and synchronization', () => {
    expect(app).toContain('value={yjsTextDraft}')
    expect(app).toContain('yjsSession.replaceText(event.target.value)')
    expect(app).toContain('yjsSession.synchronize()')
    expect(app).toContain('id="collaborative-document"')
  })

  test('explains local persistence and online/offline synchronization accurately', () => {
    expect(app).toContain('Saved on this device. Changes are queued until you reconnect.')
    expect(app).toContain('Saved on this device. Live updates synchronize with workspace members.')
    expect(app).not.toContain('Shared changes will update when you reconnect.')
    expect(app).toContain('aria-live="polite"')
  })

  test('includes responsive layout and distinct connection states', () => {
    expect(css).toContain('/* Slice 4: collaborative document workspace */')
    expect(css).toContain('.collaboration-layout')
    expect(css).toContain('.collaboration-connection.is-online')
    expect(css).toContain('.collaboration-connection.is-offline')
    expect(css).toContain('@media (max-width: 760px)')
  })
})