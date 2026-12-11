import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';
// P3 2026-10-13：标记被拆成独立气泡导致整条回复判空丢弃的兜底测试
const source = fs.readFileSync(new URL('../bridge/bridge.js', import.meta.url), 'utf8');
const code = source.slice(
  source.indexOf('function stripMarker'),
  source.indexOf('async function getHistoryRaw'),
);
function load() {
  const scope = vm.createContext({ markerFor: id => `任务${id}回复完毕。` });
  vm.runInContext(code, scope);
  return scope;
}
const ev = (seq, event_name, text) => ({
  seq, event_name, payload: { display_text: text },
});
const ID = '1000000000000000001';
const MARKER = `任务${ID}回复完毕。`;

test('正常情况：标记与正文同条，行为不变', () => {
  const { extractMarkedReply } = load();
  const events = [ev(10, 'message.assistant', `正文内容\n${MARKER}`)];
  const r = extractMarkedReply(events, 5, { seq: 10, text: events[0].payload.display_text }, ID);
  assert.equal(r.text, '正文内容');
  assert.equal(r.via, 'marker');
});

test('实测故障：标记单独成条，回退取前一条助手正文', () => {
  const { extractMarkedReply } = load();
  const events = [
    ev(22136, 'message.assistant', ''),
    ev(22138, 'message.assistant', '设好了，周四（10月15日）下午2:50，会准时通过微信提醒您。'),
    ev(22139, 'delta.presentation', '测试日程提醒（周四14:50）'),
    ev(22140, 'message.assistant', MARKER),
  ];
  const marked = { seq: 22140, text: MARKER };
  const r = extractMarkedReply(events, 22135, marked, ID);
  assert.equal(r.text, '设好了，周四（10月15日）下午2:50，会准时通过微信提醒您。');
  assert.equal(r.via, 'marker+prev');
});

test('多气泡正文按 seq 顺序拼接', () => {
  const { extractMarkedReply } = load();
  const events = [
    ev(11, 'message.assistant', '第一段'),
    ev(12, 'message.assistant', '第二段'),
    ev(13, 'message.assistant', MARKER),
  ];
  const r = extractMarkedReply(events, 10, { seq: 13, text: MARKER }, ID);
  assert.equal(r.text, '第一段\n\n第二段');
  assert.equal(r.via, 'marker+prev');
});

test('前一条正文含其他任务标记会被清掉', () => {
  const { extractMarkedReply } = load();
  const events = [
    ev(11, 'message.assistant', '正文\n任务999回复完毕。'),
    ev(12, 'message.assistant', MARKER),
  ];
  const r = extractMarkedReply(events, 10, { seq: 12, text: MARKER }, ID);
  assert.equal(r.text, '正文');
});

test('前后都无正文时保持原行为：返回空', () => {
  const { extractMarkedReply } = load();
  const events = [ev(12, 'message.assistant', MARKER)];
  const r = extractMarkedReply(events, 10, { seq: 12, text: MARKER }, ID);
  assert.equal(r.text, '');
  assert.equal(r.via, 'marker');
});

test('baseline 之前的旧消息不参与拼接', () => {
  const { extractMarkedReply } = load();
  const events = [
    ev(5, 'message.assistant', '旧轮次的正文'),
    ev(12, 'message.assistant', MARKER),
  ];
  const r = extractMarkedReply(events, 10, { seq: 12, text: MARKER }, ID);
  assert.equal(r.text, '');
});
