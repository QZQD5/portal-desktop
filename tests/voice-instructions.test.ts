import { expect, it } from 'vitest';
import { voiceToolCatalog } from '../desktop/shared/voice-realtime';
import { voiceInstructions } from '../scripts/voice-instructions';

it('keeps small talk direct and delegates personal judgments and commitments to Being', () => {
  expect(voiceInstructions).toMatch(/寒暄、安慰、普通聊天.*可直接回答/);
  expect(voiceInstructions).toMatch(/个人经历.*个人观点.*关系立场.*承诺.*spawn_thinking/);
  expect(voiceInstructions).toContain('不代答、不提前答应');
  expect(voiceInstructions).toMatch(/原文、口播稿和播放回执.*不推断用户听见/);
  const delegate = voiceToolCatalog.find(tool => tool.name === 'spawn_thinking');
  expect(delegate?.description).toMatch(/长期记忆.*个人经历.*个人观点.*关系立场.*承诺/);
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
  const update = voiceToolCatalog.find(tool => tool.name === 'update_agent_task');
  expect(update?.description).toContain('仅用于纠正正在执行的工作');
});
