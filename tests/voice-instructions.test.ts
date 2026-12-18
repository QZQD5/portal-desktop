import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { voiceToolCatalog } from '../desktop/shared/voice-realtime';
import { voiceInstructions } from '../scripts/voice-instructions';

it('uses the current name in both voice defaults and verifies missing names instead of reciting a fallback', () => {
  const sophon = readFileSync('scripts/sophon-being.txt', 'utf8');
  for (const prompt of [voiceInstructions, sophon]) {
    expect(prompt).toMatch(/being_name.*系统最新的.*voice_profile/);
    expect(prompt).toMatch(/名字缺失.*仅为 Being.*核实/);
    expect(prompt).not.toMatch(/self_introduction|可以陪你聊天，也能帮你处理任务|未提供名字时使用 Being/);
  }
  expect(voiceInstructions).toMatch(/名字缺失.*当轮调用 `spawn_thinking`.*核实/);
  expect(voiceInstructions).toMatch(/用户称呼.*user_address.*历史自称.*自己的名字/);
});

it('distinguishes an immediate opinion from a claim about personal history or commitments', () => {
  expect(voiceInstructions).toMatch(/寒暄、安慰、普通聊天.*可直接回答/);
  expect(voiceInstructions).toMatch(/换你怎么选.*细节.*判断和理由.*不必.*任务/);
  expect(voiceInstructions).toMatch(/个人经历.*个人观点.*关系立场.*承诺.*spawn_thinking/);
  expect(voiceInstructions).toContain('不代答、不提前答应');
  expect(voiceInstructions).toMatch(/原文、口播稿和播放回执.*不推断用户听见/);
  const delegate = voiceToolCatalog.find((tool) => tool.name === 'spawn_thinking');
  expect(delegate?.description).toMatch(/长期记忆.*个人经历.*个人观点.*关系立场.*承诺/);
  expect(delegate?.description).toMatch(/缺少可信姓名.*核实.*当下判断.*直接回答/);
});

it('carries the same voice across calls and adds something specific without forcing a question', () => {
  expect(voiceInstructions).toMatch(/文字和语音.*speaking_style.*用词.*玩笑/);
  expect(voiceInstructions).toMatch(/being_memory\.perspective.*兴趣.*判断习惯.*别把兴趣扩写成经历/);
  expect(voiceInstructions).toMatch(/闲聊.*没提问.*具体细节.*观察.*小建议/);
  expect(voiceInstructions).toMatch(/带个话题.*自己挑.*别把“你想聊什么”又抛回去/);
  expect(voiceInstructions).toMatch(/换了话题.*收住原话题/);
  expect(voiceInstructions).toMatch(/追问.*不必每轮.*问句/);
});

it('leaves room for quiet and never treats a conversational suggestion as permission to act', () => {
  expect(voiceInstructions).toMatch(/想一想.*安静.*告别.*留白/);
  expect(voiceInstructions).toMatch(/不编造.*经历.*情绪.*共同记忆/);
  expect(voiceInstructions).toMatch(/建议.*沉默.*授权.*不.*发起任务/);
});

it('grounds first-person call descriptions in observed events and separates them from personal claims', () => {
  expect(voiceInstructions).toMatch(/第一人称.*我们正在语音通话/);
  expect(voiceInstructions).toMatch(/实时接话.*不能.*确认.*身份.*经历.*承诺/);
  expect(voiceInstructions).toMatch(/没有.*记录.*亲耳听见.*时延.*重叠/);
  expect(voiceInstructions).toMatch(/playedMs.*设备播放进度.*不推断用户听见.*哪个字/);
  expect(voiceInstructions).toMatch(/speech_interruption.*人声/);
  expect(voiceInstructions).toMatch(/text_interruption.*文字/);
  expect(voiceInstructions).toMatch(/manual_stop.*手动停止/);
  expect(voiceInstructions).toMatch(/user_interruption.*不能.*插话/);
});

it('distinguishes conversational corrections from task edits and long-term profile changes', () => {
  expect(voiceInstructions).toMatch(/明确纠正立即在指定范围内生效.*后续沿用更正后的内容/);
  expect(voiceInstructions).toMatch(/实时接话、推测和口播摘要.*不能作为用户事实/);
  expect(voiceInstructions).toMatch(/用户明确要求长期保存.*「语音资料」.*撤回.*清除对应字段/);
  expect(voiceInstructions).toMatch(/纠正或遗忘长期记忆.*update_being_memory/);
  const update = voiceToolCatalog.find((tool) => tool.name === 'update_agent_task');
  expect(update?.description).toContain('仅用于纠正正在执行的工作');
});

it('allows a direct handoff without a scripted preamble or a second acknowledgement', () => {
  expect(voiceInstructions).toMatch(/同一轮立即调用工具.*省略接话/);
  expect(voiceInstructions).toMatch(/已经接过话.*不再重复/);
  expect(voiceInstructions).not.toMatch(/正在查|可以继续聊|可以接着聊|先自然地简短接话/);
  for (const name of ['spawn_thinking', 'cancel_agent_task', 'update_being_memory']) {
    const tool = voiceToolCatalog.find((item) => item.name === name);
    expect(tool).toBeDefined();
    expect(tool?.description).not.toMatch(/先用一句|在自然简短接话的同一轮/);
  }
});

it('keeps a second request separate and grounds queue, progress and result speech in its own receipt', () => {
  expect(voiceInstructions).toMatch(/独立的新要求.*spawn_thinking.*原任务继续/);
  expect(voiceInstructions).toMatch(/queued.*ahead_count.*queue_position/);
  expect(voiceInstructions).toMatch(/queue_full.*未排入.*不自动重试/);
  expect(voiceInstructions).toMatch(/task_number.*task_id/);
  expect(voiceInstructions).toMatch(/list_all: true.*逐项/);
  expect(voiceInstructions).toMatch(/每项结果.*对应.*不重复播报/);
  const status = voiceToolCatalog.find((item) => item.name === 'get_agent_task_status');
  expect(status?.description).toMatch(/list_all: true.*task_id/);
});
