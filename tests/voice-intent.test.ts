import { expect, it } from 'vitest';
import {
  dispatchIntent,
  isBackchannel,
  isReadOnlyVoiceQuery,
  isTaskCorrection,
  isTaskStatusQuestion,
  isVagueTaskCorrection,
  needsFreshTool,
  promisedAction,
} from '../desktop/shared/voice-dispatch';

it.each([
  '请问，明天深圳市会不会下雨？',
  '麻烦你帮我看看周末济南和青岛的天气预报吧。',
  '北京、上海和南京明天气温多少度？',
  '能不能帮我看一下今天哈尔滨的天气？',
  '苏州天气好吗？',
  '明天要带伞吗？',
  '这边现在几度啊？',
  '南宁明天天气如何？',
  '我今天有哪些会议？',
  '我明天有什么安排？',
  '请帮我看看下周的日程。',
  '我有多少封未读邮件？',
  '能帮我查一下今天有没有收到新私信吗？',
  '看看小王发给我的私信',
  '帮我看一下小赵和小陈给我发来的消息',
  '帮我查一下 Alice 发给我的邮件',
  'Could you please check my schedule tomorrow?',
  'Check my unread emails please.',
])('recovers an independent read using the final request for %s', (text) => {
  expect(dispatchIntent(text)).toBe('read');
  expect(isReadOnlyVoiceQuery(text)).toBe(true);
  expect(isTaskStatusQuestion(text)).toBe(false);
  expect(isTaskCorrection(text)).toBe(false);
});

it.each([
  '帮我看看小赵和小陈的消息',
  '查下他今天的日程',
  '把我的私信转发给小陈',
  '帮我看看回复小王发给我的私信',
  '查看删除小陈发给我的消息',
  '帮我看一下分享小张发给我的邮件',
  '查看导出小王发给我的邮件',
  '帮我查一下Delete发给我的邮件',
  '看看转发发给我的消息',
  '查一下今天的天气然后发给我',
  '看看杭州和把它发给小王的天气',
  '帮我查一下退订明天的天气',
  '帮我看一下验证码发给我的消息',
  '别看我的邮件',
  '今天没什么安排',
  '周三呢',
  '我和小王在讨论明天会不会下雨',
  '刚才那个办完了吗？',
  '能不能先别查我的私信？',
  'Check my unread DMs and delete them.',
  'Can you check my private messages if I ask?',
])('never bypasses normal routing for %s', (text) => {
  expect(isReadOnlyVoiceQuery(text)).toBe(false);
  expect(dispatchIntent(text)).not.toBe('read');
});

it.each([
  '请帮我发封邮件给小黄',
  '给张三和李四发个消息',
  '麻烦你把刚写的文档发给小李',
  '把明天的行程整理成表',
  '能帮我预订明天去重庆的票吗？',
  '你可以帮我提交一下工作报告吗？',
  '帮我删除昨天的文件',
  '帮我回复一下私信',
  '请处理这个问题',
  '帮我通知团队',
  '给我查一下上周的销售额',
  '发消息给 Alice',
  'Please book a cab.',
  'Could you send an email?',
])('can clarify an unfulfilled action but cannot perform it for %s', (text) => {
  expect(dispatchIntent(text)).toBe('action');
  expect(isReadOnlyVoiceQuery(text)).toBe(false);
});

it.each([
  '查一下天气是什么意思？',
  '请帮我说一遍“查天气”',
  '如果我说给我发封邮件',
  '你说给他发消息',
  '把那封信发给小李，算了，别发',
  '帮我先别发给小李',
  '发给小李的话会怎么样？',
  '帮我查查私信，然后再帮我回复',
  '给张三发短信，比如节日快乐',
  '不要订机票',
  '你好吗？',
  '天气真好',
  '明天去杭州走走',
  '给我设个提醒',
  '别改了',
])(
  'does not initiate recovery for a quote, condition, compound instruction or chat for %s',
  (text) => {
    expect(dispatchIntent(text)).toBeUndefined();
  },
);

it.each([
  '刚才那个怎么样了？',
  '办完了吗',
  '查到了吗？',
  '那件事有结果了吗？',
  '上一个任务的进度呢？',
  '任务进行到哪一步了？',
  '你发出去了没？',
  '处理得怎么样了',
  '现在查好了没有？',
  '那你做好了吗？',
  '刚才那封邮件发出去了吗？',
  '已经提交成功了吗？',
  'Is it done?',
])('follows the existing job for %s', (text) => {
  expect(isTaskStatusQuestion(text)).toBe(true);
  expect(isTaskCorrection(text)).toBe(false);
  expect(dispatchIntent(text)).toBeUndefined();
});

it.each([
  '今天杭州的天气怎么样？',
  '你怎么样了？',
  '你身体好了吗？',
  '现在怎么样？',
  '我找到了。',
  '刚刚天气怎么样了？',
  '刚才那个故事怎么样',
  '工作压力怎么样？',
  '你准备好了吗？',
  '小李办完了吗？',
  '刚才那个怎么样了，另外帮我发条消息',
  '如果完成了告诉我',
  '替我查一下天气',
])('does not treat a different topic as a progress check for %s', (text) => {
  expect(isTaskStatusQuestion(text)).toBe(false);
});

it.each([
  '那你再帮我改一下',
  '帮我修改一下刚才那个',
  '麻烦把它调整一下',
  '刚才那个，改一下吧。',
  '那你再帮我改一下吗？',
  '能不能再补充一下？',
])('asks what should change before an update for %s', (text) => {
  expect(isTaskCorrection(text)).toBe(true);
  expect(isVagueTaskCorrection(text)).toBe(true);
  expect(dispatchIntent(text)).toBeUndefined();
});

it.each([
  '把刚才那个改成周三',
  '换成明天吧',
  '改到晚上八点',
  '把时间改为十点',
  '收件人换成小张',
  '把刚才那封邮件的标题改成会议通知',
  'Move it to Friday.',
])('distinguishes an explicit change from a missing argument for %s', (text) => {
  expect(isTaskCorrection(text)).toBe(true);
  expect(isVagueTaskCorrection(text)).toBe(false);
  expect(dispatchIntent(text)).toBeUndefined();
});

it.each([
  '帮我改一下这个新文件',
  '把这份新合同改成 PDF',
  '帮我修改明天的日程安排',
  '把张三的项目改为公开',
  '别改成周三',
  '如果改成周三会怎么样？',
  '她说改成周三',
  '不要修改',
  '改成周三然后帮我发邮件',
  '给我查个天气',
  '换个话题吧',
])('does not route a separate request or hypothetical to an old task for %s', (text) => {
  expect(isTaskCorrection(text)).toBe(false);
  expect(isVagueTaskCorrection(text)).toBe(false);
});

it.each([
  '嗯，嗯。',
  '嗯哼',
  '对',
  '对对对',
  '哦哦',
  '对啊',
  '这样啊',
  '我在听',
  '是的是的',
  '是的，是的。',
  '嗯，我听着呢',
  'Uh-huh.',
  'Mhm.',
])('recognizes a short listening cue for %s', (text) => expect(isBackchannel(text)).toBe(true));
it.each([
  '嗯？',
  '对吗',
  '对，等一下',
  '嗯，不是这样',
  '嗯嗯继续吧',
  '我在听你说什么？',
  '是的是的，先停一下',
  '停',
  '别说了',
  '不对',
  '好',
  '可以',
  '继续',
  'yes',
  'no',
])('keeps a question, confirmation or interruption for %s', (text) =>
  expect(isBackchannel(text)).toBe(false),
);

it.each([
  '好，我现在就发。',
  '好的，马上给他发。',
  '我来安排。',
  '稍等一下。',
  '交给我吧。',
  '已经通知他们了。',
  '发出去了。',
  '我已经帮你提交申请了。',
  '办好了。',
  '没问题。',
  'Done.',
  'I’ll send that.',
  'Let me check.',
  'I have submitted that for you.',
])('detects an unsupported commitment for %s', (text) => expect(promisedAction(text)).toBe(true));

it.each([
  '你希望我发给谁？',
  '我还没发。',
  '还需要你确认。',
  '服务忙，我没能提交。',
  '我现在在这。',
  '我会唱歌。',
  '我先听你说。',
  '今天的天气真好。',
  '你确认后我再发。',
  '我无法发送。',
  'I have a question.',
  'I cannot do that.',
  'I have not sent it.',
  'Shall I send it?',
])('does not confuse a question, failure or chat with a promise for %s', (text) => {
  expect(promisedAction(text)).toBe(false);
});

it('does not authorize an early tool with different recipients or a cancellation', () => {
  expect(needsFreshTool('给小李发资料', '给小李发资料', '给小李发资料')).toBe(false);
  expect(needsFreshTool('给小李和小陈发资料', '给小李发资料', '给小李发资料')).toBe(true);
  expect(needsFreshTool('先别发给小李', '', '先别发给小李')).toBe(true);
  expect(needsFreshTool('Send this, never mind', 'Send this', 'Send this')).toBe(true);
});
