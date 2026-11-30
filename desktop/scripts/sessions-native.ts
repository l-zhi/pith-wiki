import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/** Keyboard session actions against real JSONL; permission failures happen before mutation. */
export async function checkSessions({ verify, js, press, until }: {
  verify: boolean; js: (code: string) => Promise<any>; press: (key: string, code: number) => Promise<void>;
  until: (check: () => Promise<boolean>, label: string) => Promise<void>;
}) {
  const directory = path.join(process.env.PITH_WIKI_HOME!, 'sessions');
  const oldFile = path.join(directory, 'old.jsonl'), otherFile = path.join(directory, 'other.jsonl');
  const row = (id: string) => `document.querySelector('[data-session-id="${id}"]')`;
  const action = (id: string, name: string) => `${row(id)}.querySelector('[data-session-action="${name}"]')`;
  const title = () => JSON.parse(fs.readFileSync(oldFile, 'utf8').split('\n')[0]).title;
  const draft = `  Revised   session ${'长标题'.repeat(30)}  `;
  const clean = draft.replace(/\s+/g, ' ').trim().slice(0, 64);
  if (!verify) { await until(() => js("!!document.querySelector('#onboarding-title')"), 'Optional model setup'); await press('Escape', 27); }
  await until(() => js("!!document.querySelector('.lb-browser')"), 'Local browsing after bootstrap');
  await until(() => js("Array.from(document.querySelectorAll('aside button')).some(e=>e.textContent==='Chat')"), 'Chat navigation');
  await js("Array.from(document.querySelectorAll('aside button')).find(e=>e.textContent==='Chat').click()");
  await until(() => js("!!document.querySelector('.session-list')"), 'Session list');
  await until(() => js(`!!${row('old')}`), 'Old session');
  assert.equal(await js("document.querySelectorAll('.session-list button button,.session-list button [role=button]').length"), 0);
  const open = async (id: string) => { await js(`${row(id)}.querySelector('button').focus()`); await press('Enter', 13); };
  await open('old');
  await until(() => js("document.body.textContent.includes('Old question')"), 'Persisted messages visible');
  // Read actual production markup at the 980px test viewport. The header's old
  // model differs from both per-message routes and must never replace them.
  const checkModelMarkers = async () => {
    const expected = [
      { body: 'Legacy answer without a recorded model.' },
      { body: 'Answer from the first archived API.', provider: 'Archived service A', model: 'archived-model-alpha' },
      { body: 'Answer from the second archived API.', provider: 'Archived service B', model: 'archived-model-beta-' + 'long-model-name-'.repeat(12) },
    ];
    for (const item of expected) {
      const actual = await js(`(()=>{
        const body=Array.from(document.querySelectorAll('.pith-md')).find(e=>e.textContent.trim()===${JSON.stringify(item.body)});
        if(!body) return null;
        const label=body.previousElementSibling.querySelector('[title]');
        const rect=label?.getBoundingClientRect();
        return {hasModel:!!label,text:label?.textContent,title:label?.getAttribute('title'),aria:label?.getAttribute('aria-label'),
          width:rect?.width,right:rect?.right,viewport:innerWidth,scroll:label?.scrollWidth,client:label?.clientWidth,
          overflow:label&&getComputedStyle(label).textOverflow};
      })()`);
      assert(actual, 'Stored reply is readable');
      assert.equal(actual.hasModel, Boolean(item.model), 'A legacy reply without provenance gets no inferred model');
      if (item.model) {
        const label = `Model requested for this turn: ${item.provider} · ${item.model}`;
        assert.equal(actual.text, item.model); assert.equal(actual.title, label); assert.equal(actual.aria, label);
        assert(actual.width > 0 && actual.right <= actual.viewport, 'Model marker fits the reading pane');
        if (item.model.length > 100) {
          assert.equal(actual.overflow, 'ellipsis');
          assert(actual.scroll > actual.client, 'Long model is clipped visually while full text remains accessible');
        }
      }
    }
    assert.equal(await js("document.querySelectorAll('[aria-label^=\"Model requested for this turn:\"]').length"), 2);
  };
  await checkModelMarkers();
  if (verify) {
    assert.equal(title(), clean); assert(!fs.existsSync(otherFile));
    assert.equal(await js(`${row('old')}.querySelector('button').getAttribute('aria-label')`), clean);
    assert.equal(await js("document.querySelectorAll('[data-session-id]').length"), 1);
    return;
  }
  const beforeRead = fs.readFileSync(oldFile);
  fs.chmodSync(directory, 0o000);
  try {
    await js("document.querySelector('button[aria-label=\"Refresh sessions\"]').focus()"); await press('Enter', 13);
    await until(() => js("!!document.querySelector('.session-list-error')"), 'Actual session directory read failure');
    assert.equal(await js(`!!${row('old')} && !!${row('other')}`), true, 'Cached sessions remain visible');
    assert.equal(await js("document.body.textContent.includes('No sessions yet.')"), false);
    assert.equal(await js("document.body.textContent.includes('Session count unavailable')"), true);
    assert.equal(await js("document.querySelector('.session-list').getAttribute('aria-busy')"), 'false');
    assert.equal(await js("document.body.textContent.includes('Old question')"), true);
  } finally { fs.chmodSync(directory, 0o700); }
  await js("document.querySelector('.session-list-error button').focus()"); await press('Enter', 13);
  // Retrying clears the old error before the filesystem read finishes. Wait for
  // the completed read and its keyboard-focus handoff, not just error dismissal.
  await until(() => js(`!document.querySelector('.session-list-error')
    && document.querySelector('.session-list')?.getAttribute('aria-busy')==='false'
    && document.activeElement===${row('old')}?.querySelector('button')`), 'Retry reads real session directory and restores focus');
  assert.equal(await js("document.activeElement.getAttribute('aria-label')"), 'Old conversation');
  assert(fs.readFileSync(oldFile).equals(beforeRead));
  const original = fs.readFileSync(oldFile);
  const fill = async (text: string) => {
    await until(() => js(`!!${row('old')}.querySelector('input')`), 'Rename field');
    await js(`(()=>{const e=${row('old')}.querySelector('input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(text)});e.dispatchEvent(new Event('input',{bubbles:true}));e.focus();})()`);
  };
  await press('Tab', 9);
  assert.equal(await js("document.activeElement.getAttribute('data-session-action')"), 'rename');
  await press('Tab', 9);
  assert.equal(await js("document.activeElement.getAttribute('data-session-action')"), 'delete');
  await js(`${action('old', 'rename')}.focus()`); await press('Enter', 13);
  await fill('Discarded title'); await press('Escape', 27);
  await until(() => js(`!${row('old')}.querySelector('input')`), 'Escape cancels rename');
  assert(fs.readFileSync(oldFile).equals(original));
  assert.equal(await js("document.activeElement.getAttribute('aria-label')"), 'Old conversation');
  await press('Tab', 9); await press('Enter', 13); await fill(' '); await press('Enter', 13);
  await until(() => js("!!document.querySelector('.session-action-error')"), 'Blank title validation');
  assert(fs.readFileSync(oldFile).equals(original));
  await fill(draft);
  fs.chmodSync(directory, 0o500);
  try {
    await press('Enter', 13);
    await until(() => js("document.querySelector('.session-action-error')?.textContent.includes('Could not rename')"), 'Rename write failure');
    assert(fs.readFileSync(oldFile).equals(original));
    assert.equal(await js(`${row('old')}.querySelector('input').value`), draft);
  } finally { fs.chmodSync(directory, 0o700); }
  await js(`${row('old')}.querySelector('input').focus()`); await press('Enter', 13);
  await until(() => js(`!${row('old')}.querySelector('input')`), 'Rename retry');
  assert.equal(title(), clean);
  assert.equal(await js(`${row('old')}.querySelector('button').getAttribute('aria-label')`), clean);
  assert.equal(fs.readFileSync(oldFile, 'utf8').split('\n').slice(1).join('\n'), original.toString().split('\n').slice(1).join('\n'));
  assert.equal(await js("!!document.querySelector('.session-action-error')"), false);
  await open('other');
  await until(() => js("document.body.textContent.includes('Other question')"), 'Second session loaded');
  await js(`${action('other', 'delete')}.focus()`); await press('Enter', 13);
  assert(fs.existsSync(otherFile), 'First press only asks for confirmation');
  assert.equal(await js(`${action('other', 'delete')}.getAttribute('aria-label').includes('source history and output files are kept')`), true);
  await until(() => js(`${action('other', 'delete')}.getAttribute('aria-label').startsWith('Remove ')`), 'Confirmation expires');
  assert(fs.existsSync(otherFile));
  fs.chmodSync(directory, 0o500);
  try {
    await press('Enter', 13); await press('Enter', 13);
    await until(() => js("document.querySelector('.session-action-error')?.textContent.includes('Could not remove')"), 'Remove filesystem failure');
    assert(fs.existsSync(otherFile));
    assert.equal(await js(`!!${row('other')}`), true);
  } finally { fs.chmodSync(directory, 0o700); }
  await js(`${action('other', 'delete')}.focus()`); await press('Enter', 13); await press('Enter', 13);
  await until(() => js(`!${row('other')}`), 'Delete retry');
  assert(!fs.existsSync(otherFile));
  await until(() => js("document.body.textContent.includes('Old question') && !document.body.textContent.includes('Other question')"), 'Remaining history loaded after active deletion');
  await checkModelMarkers();
  assert.equal(await js("document.activeElement.getAttribute('aria-label')"), clean);
  assert.equal(await js("!!document.querySelector('.session-action-error')"), false);
}
