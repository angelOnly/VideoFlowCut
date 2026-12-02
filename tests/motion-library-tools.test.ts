import assert from 'node:assert/strict';
import test from 'node:test';
import { join, resolve } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import puppeteer from 'puppeteer-core';
import { createServer } from '../apps/server/src/app.js';
import { resolveRenderBrowser } from '../packages/remotion-runtime/src/browser.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerMotionLibraryTools } from '../apps/server/src/motion-library-tools.js';

test('真实MCP协议可发现两入口，查询后按指纹读取图文，拒绝越界及无效条件',async()=>{
  const server=new McpServer({name:'motion-test',version:'1'});registerMotionLibraryTools(server,resolve('references/motion-cases/skillry'));
  const client=new Client({name:'motion-reader',version:'1'});const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);await client.connect(clientTransport);
  try{
    const listing=await client.listTools();assert.deepEqual(listing.tools.map(t=>t.name).sort(),['inspect_motion_reference_frames','read_motion_mechanism','search_motion_mechanisms']);
    const response=await client.callTool({name:'search_motion_mechanisms',arguments:{limit:3}});
    assert.ok(!response.isError);const content=response.content as Array<{type:string;text:string}>;
    const result=JSON.parse(content[0].text);assert.equal(result.cards.length,3);assert.ok(result.taxonomy);
    for(const card of result.cards){
      assert.ok(Array.isArray(card.case_context.video_types));
      assert.ok(Array.isArray(card.case_context.materials));
      assert.equal(typeof card.case_context.material_requirements,'string');
      assert.equal(typeof card.case_context.transfer_cost,'string');
    }
    const read=await client.callTool({name:'read_motion_mechanism',arguments:{id:result.cards[0].id,source_sha256:result.source_sha256}});
    assert.ok(!read.isError);assert.deepEqual((read.content as Array<{type:string}>).map(c=>c.type),['text','image']);
    const readData=JSON.parse((read.content as Array<{text:string}>)[0]!.text);
    assert.deepEqual(readData.card.case_context,result.cards[0].case_context);
    const clipRead=await client.callTool({name:'read_motion_mechanism',arguments:{id:'002-m17',include_storyboard:false}});
    assert.notEqual(clipRead.isError,true);
    const clipData=JSON.parse((clipRead.content as Array<{text:string}>)[0]!.text);
    assert.match(clipData.card.clip.path,/\/mechanisms\/m17\.mp4$/);
    assert.match(clipData.video_path,/video\.mp4$/);assert.ok(clipData.card.clip.end_ms>clipData.card.clip.start_ms);
    for(const args of [{id:'../secret'},{id:result.cards[0].id,source_sha256:'0'.repeat(64)}])assert.equal((await client.callTool({name:'read_motion_mechanism',arguments:args})).isError,true);
    assert.equal((await client.callTool({name:'search_motion_mechanisms',arguments:{holds:['未知值']}})).isError,true);
    assert.equal((await client.callTool({name:'search_motion_mechanisms',arguments:{before:'001-m01',after:'002-m16'}})).isError,true);
  }finally{await client.close();await server.close();}
});

test('动画交接可经真实协议浏览、核读和恢复采用，语义入口缺服务时明确失败',async()=>{
  const server=new McpServer({name:'mechanism-handoff',version:'1'});
  registerMotionLibraryTools(server,resolve('references/motion-cases/skillry'));
  const client=new Client({name:'motion-author',version:'1'});
  const [local,remote]=InMemoryTransport.createLinkedPair();
  await server.connect(remote);await client.connect(local);
  const query=async(args:Record<string,unknown>)=>{
    const result=await client.callTool({name:'search_motion_mechanisms',arguments:args});
    assert.notEqual(result.isError,true,JSON.stringify(result.content));
    const block=(result.content as Array<{type:string;text?:string}>).find(item=>item.type==='text');
    return JSON.parse(block!.text!);
  };
  try{
    const schema=await client.listTools();
    assert.ok(schema.tools.every(tool=>tool.annotations?.readOnlyHint===true));
    const stages=await query({limit:2});
    const ids:string[]=stages.cards.map((card:{id:string})=>card.id);
    for(const id of ids){
      const read=await client.callTool({name:'read_motion_mechanism',arguments:{id,source_sha256:stages.source_sha256}});
      assert.notEqual(read.isError,true);
      assert.deepEqual((read.content as Array<{type:string}>).map(item=>item.type),['text','image']);
    }
    const selection={v:1,source_sha256:stages.source_sha256,ids:[...ids].reverse(),adopted:[ids[0]]};
    const restored=await query({selection:'http://127.0.0.1/library/compare.html?'+new URLSearchParams({selection:JSON.stringify(selection)})});
    assert.deepEqual(restored.cards.map((card:{id:string})=>card.id),selection.ids);
    assert.deepEqual(restored.selection.adopted,selection.adopted);
    assert.deepEqual((await query({ids})).cards.map((card:{id:string})=>card.id),ids);
    for(const args of [{stages:['填充'],similar_to:ids[0]},{ids,source_sha256:'0'.repeat(64)}]){
      const refused=await client.callTool({name:'search_motion_mechanisms',arguments:args});
      assert.equal(refused.isError,true);
    }
    const missing=await client.callTool({name:'search_motion_mechanisms',arguments:{query:'依次填满网格'}});
    assert.equal(missing.isError,true);
    assert.equal(JSON.parse((missing.content as Array<{text:string}>)[0].text).code,'MOTION_SEMANTIC_UNAVAILABLE');
  }finally{await client.close();await server.close();}
});


test('真实参考切片按原片毫秒、时间码和源帧定位，切换媒体保持绝对时间', { timeout: 35_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'vfc-reference-player-'));
  const { app, application } = await createServer({ workspaceRoot: root });
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
  try {
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const result = await fetch(origin + '/api/library/reference-info?kind=motion&id=002-m17').then(response => response.json());
    assert.equal(result.source_fps, 30);
    assert.match(result.source_sha256, /^[a-f0-9]{64}$/u);
    browser = await puppeteer.launch({ executablePath: await resolveRenderBrowser(), headless: true, pipe: true });
    const page = await browser.newPage();
    await page.goto(origin + '/library/detail.html?case=tomandrieu96707-875264&mechanism=002-m17&startMs=4700&endMs=9300');
    const video = 'video[aria-label="002-m17 参考视频"]';
    const player = 'section:has(' + video + ')';
    const frameInput = player + ' input[aria-label="原片源帧号"]';
    const timeInput = player + ' input[aria-label="毫秒或 时:分:秒"]';
    const waitForPosition = (seconds: number, media: string) => page.waitForFunction((selector, time, suffix) => {
      const element = document.querySelector<HTMLVideoElement>(selector);
      return element && element.readyState >= 2 && !element.seeking && element.currentSrc.endsWith(suffix) && Math.abs(element.currentTime - time) < 0.022;
    }, {}, video, seconds, media);
    await page.waitForSelector(frameInput + ':enabled');
    await page.type(timeInput, '0:05.000');
    await page.$eval(timeInput, input => (input as HTMLInputElement).form!.requestSubmit());
    await waitForPosition(0.3, 'm17.mp4');
    const click = (label: string) => page.$$eval(player + ' button', (buttons, text) => (buttons.find(button => button.textContent === text) as HTMLButtonElement).click(), label);
    await click('后一帧');
    await waitForPosition(0.333, 'm17.mp4');
    await click('查看完整原片');
    await waitForPosition(5.033, 'video.mp4');
    await page.type(frameInput, '165');
    await page.$eval(frameInput, input => (input as HTMLInputElement).form!.requestSubmit());
    await waitForPosition(5.5, 'video.mp4');
    await click('切回切片');
    await waitForPosition(0.8, 'm17.mp4');
    await click('前一帧');
    await waitForPosition(0.767, 'm17.mp4');
    // 切换期间再次定位，新的目标应覆盖尚未生效的媒体加载位置。
    await page.evaluate((selector, control) => {
      const section = document.querySelector(selector)!;
      [...section.querySelectorAll('button')].find(button => button.textContent === '查看完整原片')!.click();
      const input = document.querySelector<HTMLInputElement>(control)!;
      input.value = '6000';
      input.form!.requestSubmit();
    }, player, timeInput);
    await waitForPosition(6, 'video.mp4');

    await page.evaluateOnNewDocument(() => {
      const original = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const response = await original(...args);
        if (String(args[0]).includes('/api/library/reference-info') && response.ok) {
          const { source_sha256 } = await response.json();
          return Response.json({ source_sha256 });
        }
        return response;
      };
    });
    await page.reload();
    await page.waitForSelector(frameInput + ':disabled');
    await page.type(timeInput, '5150');
    await page.$eval(timeInput, input => (input as HTMLInputElement).form!.requestSubmit());
    await waitForPosition(0.45, 'm17.mp4');
    assert.equal(await page.$eval(frameInput, input => (input as HTMLInputElement).disabled), true);
  } finally {
    await browser?.close();
    await app.close();
    application.close();
    await rm(root, { recursive: true, force: true });
  }
});
