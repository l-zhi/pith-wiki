import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { nativeTheme, type BrowserWindow } from 'electron';
import { signInWithAccountFixture, signOutWithAccountFixture } from './email-account-native.js';

/** Review production pages only; the design prototype is never rendered here. */
export async function checkVisualLayout(probe: { directory: string; window: BrowserWindow;
  js: (code: string) => Promise<any>; press: (key: string, code: number) => Promise<void>;
  until: (check: () => Promise<boolean>, name: string) => Promise<void> }) {
  const { directory, window, js, press, until } = probe;
  window.webContents.setBackgroundThrottling(false);
  await until(() => js("!!document.querySelector('#onboarding-title')"), 'Optional model setup');
  await press('Escape', 27);
  await until(() => js("!!document.querySelector('aside')?.textContent.includes('work')"), 'Real library loaded');
  const metrics: unknown[] = [];
  const capture = async (name: string, selector: string) => {
    await until(() => js(`!!document.querySelector(${JSON.stringify(selector)})`), name);
    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
    await js('Promise.allSettled(document.getAnimations().filter(a=>a instanceof CSSTransition).map(a=>a.finished))');
    window.webContents.invalidate();
    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
    const result = await js(`(()=>{const e=document.querySelector(${JSON.stringify(selector)}),r=e.getBoundingClientRect();
      return {viewport:[innerWidth,innerHeight],body:[document.body.clientWidth,document.body.scrollWidth],
        region:{x:r.x,y:r.y,width:r.width,height:r.height},theme:document.documentElement.dataset.theme,
        overviewHeight:document.querySelector('.td-storage')?.getBoundingClientRect().height,
        rowHeight:document.querySelector('.td-task-row')?.getBoundingClientRect().height,
        pdfSurface:(()=>{const c=document.querySelector('.ar-output-pdf-page canvas');return c?{
          width:c.width,height:c.height,displayWidth:c.getBoundingClientRect().width,displayHeight:c.getBoundingClientRect().height,density:devicePixelRatio}:null})(),
        panels:Array.from(document.querySelectorAll('.ig-scroll,.ar-scroll,.td-scroll,.settings-scroll,.settings-save-bar,main>div>div[style*="overflow-y"],dialog[open]')).map(e=>({
          name:e.className||e.tagName,client:e.clientWidth,scroll:e.scrollWidth,rect:{left:e.getBoundingClientRect().left,right:e.getBoundingClientRect().right}})),
        statuses:Array.from(document.querySelectorAll('.td-status,.ig-button.primary:not(:disabled),.schedule-dialog button[aria-pressed=true], aside button[aria-current="page"] > span:nth-child(2)')).map(element=>{
          const badge=element.firstElementChild??element;
          const rgb=s=>s.match(/[\\d.]+/g).map(Number),blend=(front,back)=>front.slice(0,3).map((x,i)=>x*(front[3]??1)+back[i]*(1-(front[3]??1)));
          const layers=[];for(let e=badge;e;e=e.parentElement)layers.push(rgb(getComputedStyle(e).backgroundColor));
          const background=layers.reverse().reduce((back,front)=>blend(front,back),[255,255,255]);
          const foreground=blend(rgb(getComputedStyle(badge).color),background);
          const luminance=c=>c.map(x=>x/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4).reduce((sum,x,i)=>sum+x*[.2126,.7152,.0722][i],0);
          const a=luminance(foreground),b=luminance(background);
          return {label:badge.textContent,foreground,background,contrast:(Math.max(a,b)+.05)/(Math.min(a,b)+.05)};
        })};})()`);
    fs.writeFileSync(path.join(directory, `${name}.png`), (await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG());
    metrics.push({ name, ...result });
    fs.writeFileSync(path.join(directory, 'layout.json'), JSON.stringify(metrics, null, 2));
    assert(result.body[1] <= result.viewport[0], `${name}: page must not overflow horizontally`);
    for (const panel of result.panels) assert(panel.scroll <= panel.client + 1, `${name}: ${panel.name} content overflows horizontally`);
    for (const status of result.statuses) assert(status.contrast >= 4.5, `${name}: ${status.label} contrast ${status.contrast}`);
  };
  for (const width of [980, 1440]) {
    window.setSize(width, width === 980 ? 600 : 900);
    for (const theme of ['light', 'dark'] as const) {
      nativeTheme.themeSource = theme;
      await until(() => js(`document.documentElement.dataset.theme===${JSON.stringify(theme)}`), `Theme ${theme}`);
      const prefix = `${width}-${theme}`;
      await js("Array.from(document.querySelectorAll('aside button')).find(e=>/^(仪表盘|Dashboard)/.test(e.textContent)).click()");
      await until(() => js("document.querySelectorAll('.td-task').length===8"), 'Real queue rows');
      await capture(`${prefix}-dashboard`, '.td-dashboard');
      await js("Array.from(document.querySelectorAll('aside button')).find(e=>e.textContent.startsWith('work')).click()");
      await until(() => js("!!document.querySelector('.lb-items')?.textContent.includes('Direct source')"), 'Mixed folder and file');
      await js("document.querySelector('.lb-folder').click()");
      await until(() => js("!!document.querySelector('.lb-items')?.textContent.includes('Main library')"), 'Nested file');
      await js("document.querySelector('.lb-item:not(.lb-folder)').click()");
      await until(() => js("!!document.querySelector('.ar-article h1')?.textContent.startsWith('Main library')"), 'Real Wiki');
      await capture(`${prefix}-reader`, '.ar-reader');
      await js("Array.from(document.querySelectorAll('aside button')).at(-1).click()");
      await until(() => js("!!document.querySelector('select[aria-label=\"Chat provider\"]')"), 'Settings loaded');
      for (const section of ['profile', 'models', 'general', 'watch', 'updates']) {
        await js(`document.querySelector('.settings-categories [data-section="${section}"]').click()`);
        await until(() => js(`document.querySelector('.settings-categories [data-section="${section}"]').getAttribute('aria-current')==='page'`), `Settings ${section}`);
        await capture(`${prefix}-settings-${section}`, 'main');
      }
      await signInWithAccountFixture({ js, until });
      await js("Array.from(document.querySelectorAll('aside button')).find(e=>/^(定时任务|Schedule)/.test(e.textContent)).click()");
      await until(() => js("!!document.querySelector('.pith-schedule')?.textContent.includes('Calendar task')"), 'Persisted schedule');
      await capture(`${prefix}-schedule`, '.pith-schedule');
      await js("document.querySelector('.pith-schedule .pith-toolbar button').click()");
      await until(() => js("!!document.querySelector('.schedule-dialog[open]')"), 'Schedule setup');
      await js("Array.from(document.querySelectorAll('.schedule-dialog button')).find(e=>e.textContent==='Recurring (cron)').click()");
      await js("Array.from(document.querySelectorAll('.schedule-dialog button')).find(e=>e.textContent==='Weekly').click()");
      await until(() => js("Array.from(document.querySelectorAll('.schedule-dialog button[aria-pressed]')).filter(e=>/^(Sun|Mon|Tue|Wed|Thu|Fri|Sat)$/.test(e.textContent)).length===7"), 'Weekday choices');
      const weeklyTree = await window.webContents.debugger.sendCommand('Accessibility.getFullAXTree');
      assert(weeklyTree.nodes.some((node: any) => !node.ignored && node.name?.value === 'Time'), `${prefix}: accessible weekly time field`);
      assert(await js(`document.querySelector('.schedule-dialog').textContent.includes(Intl.DateTimeFormat().resolvedOptions().timeZone)`), `${prefix}: effective time zone remains visible`);
      await js("Array.from(document.querySelectorAll('.schedule-dialog button')).find(e=>e.textContent==='Monthly').click()");
      await until(() => js("!!document.querySelector('.schedule-dialog select')"), 'Monthly day choice');
      const monthlyTree = await window.webContents.debugger.sendCommand('Accessibility.getFullAXTree');
      assert(monthlyTree.nodes.some((node: any) => !node.ignored && node.role?.value === 'combobox' && node.name?.value === 'Day'), `${prefix}: accessible monthly day choice`);
      await js("Array.from(document.querySelectorAll('.schedule-dialog button')).find(e=>e.textContent==='Weekly').click()");
      await capture(`${prefix}-schedule-setup`, '.schedule-dialog');
      await js("(()=>{const e=document.querySelector('.schedule-dialog textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,'Keyboard layout check');e.dispatchEvent(new Event('input',{bubbles:true}));e.focus()})()");
      let reachedSave = false;
      for (let i = 0; i < 50; i++) {
        await press('Tab', 9);
        assert.equal(await js("!!document.activeElement.closest('.schedule-dialog')"), true);
        if (await js("document.activeElement.textContent==='Save'&&!document.activeElement.disabled")) { reachedSave = true; break; }
      }
      assert(reachedSave, `${prefix}: weekly form Save reachable by Tab`);
      assert.equal(await js("(()=>{const e=document.activeElement,r=e.getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight&&e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()"), true, `${prefix}: weekly Save is visible and uncovered`);
      await press('Escape', 27);
      await until(() => js("!document.querySelector('dialog[open]')"), 'Schedule setup closed');
      await js("Array.from(document.querySelectorAll('aside button')).find(e=>/^(技能|Skills)/.test(e.textContent)).click()");
      await until(() => js("!!document.querySelector('.ig-add-mcp:not(:disabled)')"), 'Connections loaded');
      await capture(`${prefix}-connections`, '.ig-hub');
      await js("document.querySelector('.ig-add-mcp').click()");
      await capture(`${prefix}-mcp-setup`, 'dialog[open]');
      await press('Escape', 27);
      await until(() => js("!document.querySelector('dialog[open]')"), 'MCP setup closed');
      await js("document.querySelectorAll('.ig-tabs button')[1].click()");
      await until(() => js("!!document.querySelector('.ig-content')?.textContent.includes('local-review')"), 'Installed skill');
      await capture(`${prefix}-skills`, '.ig-hub');
      await signOutWithAccountFixture({ js, until });
      await js("Array.from(document.querySelectorAll('aside button')).find(e=>/^(图谱|Graph)/.test(e.textContent)).click()");
      await until(() => js("!!document.querySelector('.pith-graph canvas')"), 'Graph rendered');
      // Sigma's normal entrance runs for 3 seconds in rAF, outside the CSS animation API.
      await js('new Promise(resolve=>setTimeout(resolve,3300))');
      await capture(`${prefix}-graph`, '.pith-graph');
      await js("Array.from(document.querySelectorAll('aside button')).find(e=>/^(输出|Output)/.test(e.textContent)).click()");
      await until(() => js("!!document.querySelector('.lb-items')?.textContent.includes('chart.png')"), 'Output files');
      await js("Array.from(document.querySelectorAll('.lb-items button')).find(e=>e.textContent.includes('chart.png')).click()");
      await until(() => js("!!document.querySelector('.ar-output-image')?.naturalWidth"), 'Output image decoded');
      await capture(`${prefix}-output-image`, '.ar-reader');
      await js("Array.from(document.querySelectorAll('.lb-items button')).find(e=>e.textContent.includes('report.pdf')).click()");
      await until(() => js("!!document.querySelector('.ar-output-pdf-page[aria-busy=false] canvas')"), 'Output PDF rendered');
      await capture(`${prefix}-output-pdf`, '.ar-reader');
    }
  }
  nativeTheme.themeSource = 'system';
}
