import assert from 'node:assert/strict';
import { mergeSnapshot, applyAgentText } from '../app/message-sync.ts';

const stored = { id: 't:i', itemId: 'i', turnId: 't', role: 'assistant', text: '这是新的回复', pending: true };
const live = { ...stored, id: 'optimistic' };
assert.equal(mergeSnapshot([live], [stored])[0], live, 'unchanged snapshot preserves object and DOM identity');
for (const size of [10, 100]) {
  const current = { ...live, text: 'a'.repeat(size) };
  assert.equal(mergeSnapshot([current], [{ ...stored, text: 'a' }])[0].text, current.text);
}
const user = { id: 'local-u', turnId: 't', role: 'user', text: 'question' };
assert.equal(mergeSnapshot([user, live], [stored])[0], user, 'missing items are retained');
assert.equal(mergeSnapshot([user], [{ ...user, id: 't:u', itemId: 'u' }])[0].id, user.id);
let messages = [{ id: 'placeholder', turnId: 't', role: 'assistant', text: '', pending: true }];
messages = applyAgentText(messages, { turnId: 't', itemId: 'one', text: 'first' });
messages = applyAgentText(messages, { turnId: 't', itemId: 'two', text: 'second' });
assert.deepEqual(messages.map(m => m.text), ['first', 'second']);
messages = applyAgentText(messages, { turnId: 't', itemId: 'one', text: 'final', completed: true });
assert.equal(messages[0].id, 'placeholder');
assert.equal(messages[0].text, 'final', 'authoritative completion can correct streamed text');
assert.equal(applyAgentText(messages, { turnId: 't', itemId: 'one', text: 'late' }), messages);
assert.equal(mergeSnapshot(messages, messages), messages);
const reversed = [messages[1], messages[0]];
assert.deepEqual(mergeSnapshot(reversed, messages).map(item => item.itemId), ['one', 'two'], 'snapshot corrects out-of-order live replies');
const earlierQuestion = { id: 'earlier:u', turnId: 'earlier', itemId: 'u', role: 'user', text: '旧问题' };
const earlierAnswer = { id: 'earlier:a', turnId: 'earlier', itemId: 'a', role: 'assistant', text: '旧回复' };
const laterAnswer = { id: 'later:a', turnId: 'later', itemId: 'a', role: 'assistant', text: '新回复', pending: true };
const draft = { id: 'unconfirmed', role: 'assistant', text: '', pending: true };
assert.deepEqual(mergeSnapshot([earlierQuestion, laterAnswer], [earlierQuestion, earlierAnswer]),
  [earlierQuestion, earlierAnswer, laterAnswer], 'a delayed snapshot fills the earlier turn before live output');
assert.deepEqual(mergeSnapshot([earlierQuestion, laterAnswer, earlierAnswer], [earlierQuestion, earlierAnswer]),
  [earlierQuestion, earlierAnswer, laterAnswer], 'keep each turn together when the snapshot omits newer live replies');
assert.deepEqual(mergeSnapshot([laterAnswer], [{ ...laterAnswer, id: 'later:u', itemId: 'u', role: 'user' }]).map(item => item.role),
  ['user', 'assistant'], 'a recovered prompt precedes its existing streamed answer');
const secondAnswer = { ...earlierAnswer, id: 'earlier:b', itemId: 'b', text: '中间回复' };
const thirdAnswer = { ...earlierAnswer, id: 'earlier:c', itemId: 'c', text: '后续回复', pending: true };
assert.deepEqual(mergeSnapshot([earlierQuestion, earlierAnswer, thirdAnswer], [earlierQuestion, earlierAnswer, secondAnswer]),
  [earlierQuestion, earlierAnswer, secondAnswer, thirdAnswer], 'an incomplete snapshot can also fill gaps within a turn');
assert.deepEqual(mergeSnapshot([earlierQuestion, earlierAnswer, thirdAnswer, laterAnswer], [earlierQuestion, earlierAnswer, secondAnswer, laterAnswer]),
  [earlierQuestion, earlierAnswer, secondAnswer, thirdAnswer, laterAnswer], 'an anchor in a later turn cannot shift the gap past live text');
const lateLive = applyAgentText([earlierQuestion, laterAnswer, draft], { turnId: 'earlier', itemId: 'a', text: '旧回复' });
assert.deepEqual(lateLive.map(item => item.id), [earlierQuestion.id, earlierAnswer.id, laterAnswer.id, draft.id],
  'late events remain in their own turn and leave the unconfirmed draft alone');
console.log('PALM_V027_MESSAGE_SYNC_OK');

const { readFileSync } = await import('node:fs');
const { default: ts } = await import('typescript');
const page = readFileSync(new URL('../app/page.tsx', import.meta.url), 'utf8');
const source = page.slice(page.indexOf('function messagesFromThread('), page.indexOf('export default function Home'));
const parse = new Function('executionStep', 'textFromContent', 'mergeExecutionStep', 'parseUserMessage',
  ts.transpile(source, { target: ts.ScriptTarget.ES2022 }) + ';return messagesFromThread;')(
    () => null, () => '', () => [], text => ({ text }));
const snapshot = { turns: [{ id: 't', items: [{ id: 'i', type: 'agentMessage', text: 'answer' }] }] };
assert.deepEqual(parse(snapshot), parse(snapshot), 'history keys remain stable');
assert.equal(parse(snapshot)[0].itemId, 'i');
const legacy = { turns: [{ items: [{ type: 'agentMessage', text: 'legacy' }] }] };
assert.deepEqual(parse(legacy), parse(legacy), 'legacy keys remain stable');

const refreshStart = page.indexOf('  const refreshThreadMessages = useCallback(');
const refreshEnd = page.indexOf('  const handleFinishedTask =', refreshStart);
const refreshSource = page.slice(refreshStart, refreshEnd);
const bindRefresh = new Function(
  'useCallback', 'runningRef', 'runCoordinator', 'snapshotCoordinator',
  'snapshotGenerationRef', 'streamRevisionRef', 'fetch', 'messagesFromThread',
  'threadIdRef', 'projectIdRef', 'setMessages', 'mergeSnapshot',
  ts.transpile(refreshSource, { target: ts.ScriptTarget.ES2022 }) + ';return refreshThreadMessages;',
);
const runningRef = { current: false };
const runCoordinator = { current: { turnId: 'old-turn' } };
const streamRevisionRef = { current: 0 };
let deliverSnapshot;
const delayedResponse = new Promise(resolve => { deliverSnapshot = resolve; });
let transcript = [];
const refresh = bindRefresh(fn => fn, runningRef, runCoordinator,
  { current: { run: (_key, work) => work() } }, { current: 0 }, streamRevisionRef,
  () => delayedResponse, parse, { current: 'thread' }, { current: 'project' },
  update => { transcript = update(transcript); }, mergeSnapshot);

const recovery = refresh('thread', 'project', true, false);
runningRef.current = true;
runCoordinator.current.turnId = 'new-turn';
streamRevisionRef.current++;
const delta = { turnId: 'new-turn', itemId: 'answer', text: '新回复' };
transcript = applyAgentText(transcript, delta);
deliverSnapshot({ ok: true, json: async () => ({
  thread: { turns: [{ id: 'new-turn', status: 'inProgress',
    items: [{ id: 'answer', type: 'agentMessage', text: '新' }] }] },
}) });
assert.equal(await recovery, true, 'a forced refresh can still recover after live events');
transcript = applyAgentText(transcript, { ...delta, text: '仍在继续' });
assert.equal(transcript[0].text, '新回复仍在继续', 'a previous turn refresh leaves the new reply streaming');
