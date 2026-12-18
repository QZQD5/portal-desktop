import { sensitiveVoiceText } from './voice-utilities';
import { taskTopic } from './voice-supervision';

const sentence = (text: string) =>
  text
    .trim()
    .replace(/[。！？.!?～~]+$/, '')
    .replace(/([\u4e00-\u9fff]) +(?=[\u4e00-\u9fff])/g, '$1');

// Only direct personal questions. Quoted speech, a third party's name and
// compound requests still need the model to interpret the full utterance.
export function personalQuestion(text: string) {
  if (text.length > 100 || sensitiveVoiceText.test(text)) return;
  const question = sentence(text).replace(/^(?:请问|喂|所以|那|我想知道)[，, ]*/, '');
  if (
    /^(?:(?:你(?:自己)?(?:到底|究竟|真的)?(?:是谁|叫(?:什么|啥)(?:名字|名)?|叫什么来着)|你(?:自己)?的名字(?:到底)?(?:是什么|叫什么|呢)|你知道你(?:自己)?是谁吗|介绍一下你自己|自我介绍(?:一下)?)[啊呀呢嘛吗]?[，,？? ]*){1,2}$/u.test(
      question,
    ) ||
    /^(?:who (?:are you|am i speaking (?:to|with))|what(?:'s| is) your (?:real )?name|introduce yourself)$/i.test(
      question,
    )
  )
    return 'name';
  if (
    /^(?:你(?:有(?:没有)?什么想(?:跟我|和我|对我)?(?:说|聊|分享)的|(?:今天|现在)?想聊(?:点)?(?:什么|啥)|来(?:选|找|起|挑|开)(?:一?个)?话题|主动(?:说|聊)(?:点|些)什么)|聊点你(?:自己)?感兴趣的)[吧吗呢呀啊]?$/.test(
      question,
    ) ||
    /^(?:what (?:would you like|do you want) to talk about|pick a topic)$/i.test(question)
  )
    return 'topic';
  if (
    /^(?:你(?:自己|本人)(?:到底|真的)?(?:怎么看|怎么想|有什么看法|更喜欢|最喜欢|想聊)|你(?:最喜欢|最在意|最关心|最近在想|自己有什么想聊的)|你(?:还)?记得我们|你怎么看(?:待)?我们(?:俩)?的关系|说说你(?:自己)?的(?:故事|经历))[^，,。！？!?]*$/u.test(
      question,
    ) ||
    /^(?:what (?:do you personally think|is your (?:favorite|favourite))|do you remember when we|tell me your story)\b[^,.!?]*$/i.test(
      question,
    )
  )
    return 'personal';
}

// Short assent is only a candidate while someone else is speaking. Never
// swallow a question, an imperative, or the answer to a pending confirmation.
export function isBackchannel(text: string): boolean {
  return (
    !/[?？]/.test(text) &&
    /^(?:嗯{1,3}|嗯哼|哦{1,3}|噢{1,3}|对{1,3}|对的|对啊|没错|是啊|是的[，,]?\s*是的|(?:嗯{1,2}[，,]?\s*)?我(?:在听|听着)呢?|这样啊|m+h+m+|uh[ -]?huh|yeah)$/i.test(
      sentence(text).replace(/([嗯对哦噢])[，,] *(?=\1)/g, '$1'),
    )
  );
}

// Keep "the second one" tied to the original task, not its changing queue position.
export function progressTarget(text: string) {
  const request = sentence(text)
    .replace(/^(?:那|对了)[，,]?\s*/, '')
    .replace(/[啊呀呢嘛]$/, '');
  if (
    /^(?:(?:现在|刚才|目前)?(?:这|那)?(?:[几两俩三四五六2-6各每]|全部|所有)?(?:个|件|项)?(?:的)?(?:任务|事情|事儿?|工作)(?:现在|各自|分别)?(?:都|的)?(?:什么进度|进度(?:如何|怎么样|到哪了)?|怎么样了|办得怎么样了?|有哪些|到哪一步了|完成了吗|有结果了吗)|(?:[这那][几两俩三四五六2-6][个件项]|它们)?都(?:怎么样了|办完了吗|有结果了吗|做好了吗)|(?:还有|现在有)(?:几个|哪些)任务(?:在排队|在处理)?|(?:how are|what is the status of) (?:all )?(?:my |the )?tasks)$/i.test(
      request,
    )
  )
    return 'all';
  const target = request.match(
    /^(?:刚才|之前)?(?:的|那个|那件)?(第[一二两三四五六七八九\d]+(?:个|件|项)|天气|日程|待办|会议|私信|邮件|消息|新闻)(?:那件|那个|的)?(?:任务|事|查询)?[，,]?\s*(?:现在|的)?(?:进度(?:如何|怎么样)?|查(?:完|好|到)了?(?:吗|没有|没)|办完了?吗|有结果了?吗|处理得怎么样了?|到哪一步了|还在排队吗|排到哪里?了|排在?第几位?|怎么样了)$/,
  )?.[1];
  if (!target) return;
  if (/^第/.test(target)) {
    const index = target.slice(1, -1);
    // i18n-ignore: Ordinal numerals recognized in Chinese speech transcripts.
    return Number(index) || (/^两$/.test(index) ? 2 : '零一二三四五六七八九'.indexOf(index));
  }
  if (/怎么样了$/.test(request) && !/任务|那件/.test(request)) return;
  return taskTopic(target);
}

// An ambiguous "how is it?" alone can refer to the current conversation.
// Require either a work/result verb or an explicit reference to the last job.
export function isTaskStatusQuestion(text: string): boolean {
  if (progressTarget(text) !== undefined) return true;
  const request = sentence(text)
    .replace(/^(?:那(?![件项条个份封])|所以|对了)[，,]?\s*/, '')
    .replace(/[啊呀呢嘛]$/, '');
  const reference =
    /^(?:(?:刚才|刚刚|之前|上次)(?:你)?(?:说的|那个|那件|那项|那条|那份|那封|的)?|上一个|上一件|上一项|那件|那项|这件|这项)(?:事情|事儿?|任务|工作|请求|邮件|消息)?[，,]?\s*|^(?:那个|这个|当前的?|我的?)?(?:任务|工作|请求)[，,]?\s*/;
  const subject = request.replace(reference, '');
  const question = subject.replace(/^你?(?:现在|已经)?/, '');
  if (
    subject !== request &&
    /^(?:怎么样了?|咋样了?|如何了?|好了?吗|还要多久|的?进度|的?结果|还有多久|有进展了?吗)$/.test(
      question,
    )
  )
    return true;
  return (
    /^(?:办[完好成]|做[完好]|搞定|完成|查[到完好]|找到|发出去|发送成功|提交成功|处理[完好]|跑完|执行完|有结果|结果出来|还在处理|还在进行)了?(?:吗|没有|没)$/.test(
      question,
    ) ||
    /^(?:(?:办|做|处理|查|进展|执行)[得的]?(?:怎么样|如何)了?|进度(?:到哪了|如何|怎么样)|(?:进行|做|办|处理)?到哪一步了)$/.test(
      question,
    ) ||
    /^(?:is (?:it|that|the task) (?:done|finished)|any (?:news|updates?) on (?:it|that)|did you (?:finish it|send it|find it))$/i.test(
      request,
    )
  );
}

function correctionText(text: string) {
  if (
    text.length > 120 ||
    sensitiveVoiceText.test(text) ||
    /[「」『』“”‘’"：:；;\n]|如果|假如|要是|比如|复述|不要|不用|别|算了|取消|他说|她说|你说|我说|顺便|然后|另外/.test(
      text,
    )
  )
    return '';
  return sentence(text)
    .replace(/^(?:那(?![件项条个份封])|对了)[，,]?\s*/, '')
    .replace(/^(?:能不能|能|可以)?(?:请你?|麻烦你?|你)?再?(?:帮我|给我|替我)?再?/, '')
    .replace(/[吧啊呀吗]$/, '');
}

const priorWork =
  /^(?:把|将)?(?:(?:刚才|刚刚|之前)(?:的|说的)?(?:那个|那件|那项|那条|那份|那封)?|上一个|上一件|上一项|那个|那件|那项|这件|这项|它)(?:事情|事|任务|工作|请求|邮件|消息|安排)?[，,]?\s*/;
const bareEdit = /^(?:改改|改一?下|修改一?下|调整一?下|换一?下|补充一?下|改一遍)$/;

/** An edit without a new value needs a clarification before any update. */
export function isVagueTaskCorrection(text: string): boolean {
  const request = correctionText(text);
  if (bareEdit.test(request.replace(priorWork, ''))) return true;
  const object = request.replace(/^(?:改|修改|调整|补充)一?下/, '');
  return object !== request && !!object && object.replace(priorWork, '') === '';
}

export function isTaskCorrection(text: string): boolean {
  if (isVagueTaskCorrection(text)) return true;
  const request = correctionText(text).replace(priorWork, '');
  return (
    /^(?:(?:把|将|的)?(?:时间|日期|地点|地址|标题|主题|收件人|金额|数量|名字|内容))?(?:改成|换成|改为|改到|调整到|调整为|推迟到|提前到)[^，,。！？!?]+$/.test(
      request,
    ) || /^(?:change|move|switch) (?:it|that) to [^,.;!?]+$/i.test(request)
  );
}

// Recovery is deliberately narrower than normal model routing. The whole
// utterance must be a standalone request. Never execute a substring of a
// quote, correction, hypothetical or compound instruction.
const queryPrefix =
  /^(?:查询|查看|查一?查|看一?看|搜索|搜一?搜|查|看|搜)(?:一下|下(?!周|午|个月|个星期))?/;
const polite =
  /^(?:(?:请问|麻烦你?|请你?)[，,]?\s*)?(?:你?(?:能不能|能否|可以|可不可以|能))?(?:你?帮我|帮忙|给我|替我)?/;
const weather =
  /的?(?:(?:天气(?:情况|预报)?|(?:最高|最低)?(?:气温|温度))(?:怎么样|咋样|如何|是多少|多少度|几度|好|热|冷)?|(?:会不会|会|要|有|有没有)(?:下雨|下雪|雨|雪)|(?:要不要|要|需要)带伞|几度|多少度|冷不冷|热不热)$/;
const weatherTime =
  /(?:今天|今日|明天|后天|今晚|明早|明晚|现在|当前|最近|周末|这周|下周|未来[一二三四五六七两\d]天)(?:上午|下午|晚上|早上)?/g;
const place =
  /^(?:当地|这里|这边|本地|我这边|我们这边|新加坡|东京|首尔|伦敦|巴黎|纽约|洛杉矶|悉尼|(?:北京|上海|广州|深圳|杭州|南京|成都|重庆|武汉|苏州|西安|天津|长沙|香港|澳门|台北|厦门|青岛|济南|大连|哈尔滨|长春|沈阳|郑州|石家庄|太原|合肥|南昌|福州|南宁|海口|昆明|贵阳|拉萨|兰州|西宁|银川|乌鲁木齐|呼和浩特|宁波|温州|无锡|常州|东莞|佛山|珠海|三亚|泉州|桂林)市?)$/;
function weatherQuery(query: string) {
  const match = weather.exec(query);
  if (!match) return false;
  const locations = query.slice(0, match.index).replace(weatherTime, '');
  if (!locations || place.test(locations)) return true;
  const cities = locations.split(/和|跟|、|以及/);
  return cities.length <= 3 && cities.every((city) => place.test(city));
}

const lookup =
  /^(?:我的?)?(?:今天|今日|昨天|明天|后天|本周|这周|下周|最近|当前|最新)?的?(?:我的?|小镇的?)?(?:有没有收到|有没有|有无|有(?:多少|几)[封条个场]?|有哪些|有什么|有|收到的?)?(?:未读的?|新的?|最新的?)?(?:日程安排|日程|待办事项|待办|会议安排|会议|安排|私信|邮件|消息|新闻(?:头条)?|篝火(?:的最新)?消息|小镇动态|配对状态)(?:有哪些|有什么|有几[条封个场]|有多少[条封个场]|怎么样|如何|吗|了没|了)?$/;
function inboundQuery(query: string) {
  // Names are only filters for messages the caller has received. In particular,
  // "张三的私信" could refer to another person's inbox.
  const match = /^(.{1,40}?)(?:发给我|给我发来?|发来给我)的(?:私信|邮件|消息)$/.exec(query);
  if (!match) return false;
  const senders = match[1].split(/和|跟|、|以及/);
  // Unrecognised names fall back to the model. Free-form text in the sender
  // slot would also accept action verbs such as "导出小王发给我的邮件".
  return (
    senders.length <= 3 &&
    senders.every((sender) => {
      const name = sender.trim();
      if (/删除|转发|发送|回复|导出|^(?:delete|send|reply|forward|export)$/i.test(name))
        return false;
      return /^(?:[小老阿张王李刘陈赵杨黄周吴徐孙胡朱高林何郭马罗梁宋郑谢韩唐冯董许邓曹曾彭肖田潘袁于蒋蔡余杜叶程苏魏吕丁任沈姚卢姜崔钟谭陆方金][\u4e00-\u9fff]{1,2}|[A-Z][a-z]{1,15})$/.test(
        name,
      );
    })
  );
}

export function isReadOnlyVoiceQuery(text: string, additional = false): boolean {
  if (additional)
    text = text.replace(/^(?:(?:另外|还有|对了|那)[，,]?\s*再?|再(?=帮我)|帮我再(?=查|看))/, '');
  if (!text || text.length > 120 || sensitiveVoiceText.test(text) || excludesDispatch(text))
    return false;
  const request = sentence(text);
  if (
    /^(?:(?:can|could|would) you )?(?:please )?(?:check|look up|show me) (?:the weather(?: today| tomorrow)?|my (?:unread |new )?(?:private messages|dms|emails?|calendar|schedule|meetings)(?: today| tomorrow)?)(?: please)?$/i.test(
      request,
    )
  )
    return true;
  const subject = request.replace(polite, '').replace(/[吧呀啊呢]$/, '');
  const query = subject.replace(queryPrefix, '');
  if (
    query === subject &&
    !/(?:怎么样|咋样|如何|多少|几[条个场封度]|有没|有无|吗|有哪些|有什么|会不会|要不要|冷不冷|热不热)/.test(
      query,
    )
  )
    return false;
  const topic = query.replace(/吗$/, '');
  return weatherQuery(topic) || lookup.test(topic) || (query !== subject && inboundQuery(topic));
}

function excludesDispatch(text: string) {
  return /[「」『』“”‘’"：:；;\n]|别|(?<!要)不要|不用|不必|不许|不需要|不想|没说|取消|停下|算了|撤回|改成|换成|改为|是说|先前|之前|刚才|刚刚|原来|继续|重试|重新|复述|重复|假如|如果|假设|要是|万一|比如|举例|怎么用|怎么说|什么意思|教我|他说|她说|你说|我说|再查|再看|再帮|顺便|然后|接着|否则|或者|的话|又要|\b(?:if|unless|instead|cancel|never mind|don't|do not|forget it)\b/i.test(
    text,
  );
}

// A speculative tool can only use parameters from the final request. Do not
// let a partial sentence authorize an action after a name or condition changes.
export function needsFreshTool(text: string, partial: string, objective: unknown) {
  // An early write needs something to compare with the caller's final words.
  if (!partial && typeof objective !== 'string') return true;
  if (
    excludesDispatch(text) ||
    /不是|不对|停一?下|等一?下|等等|换一下|改一下|算啦|\bno\b/i.test(text)
  )
    return true;
  const scope = (value: string) =>
    value
      .trim()
      .replace(/^(?:请你?|麻烦你?)?(?:你?帮我|替我)?/, '')
      .replace(/[\s，,。.!！?？]/g, '');
  if (partial && scope(partial) !== scope(text)) return true;
  return typeof objective === 'string' && scope(objective) !== scope(text);
}

/** A missing call cannot authorize an action. Only these explicit reads may
 * be submitted verbatim. Other commands can at most trigger clarification. */
export function dispatchIntent(transcript: string): 'read' | 'action' | undefined {
  if (!transcript || transcript.length > 120 || sensitiveVoiceText.test(transcript)) return;
  if (isReadOnlyVoiceQuery(transcript)) return 'read';
  if (excludesDispatch(transcript)) return;
  if (isTaskStatusQuestion(transcript) || isTaskCorrection(transcript)) return;
  const text = sentence(transcript);
  const request = text.replace(polite, '');
  if (
    (request !== text &&
      /^(?:查|看|找|搜|整理|总结|分析|做|生成|创建|写|打开|关闭|联系|订|预订|预定|买|购买|下单|安排|给|把|向|下载|上传|发|转|读|回|通知|删除|删掉|更新|提交|处理|办|执行|运行|保存|分享|导出|导入|列出|申请|预约|确认|叫|打电话|修改)/.test(
        request,
      )) ||
    /^(?:发(?:一条|一?个|一?封|给|送|消息|邮件|私信)|给.{1,30}(?:发|回|打电话|转账)|把.{1,36}(?:发|转|删|整理|总结|处理|写|上传|下载|保存|分享|改|提交)|查一?下|查询|搜索|查查|搜一?下|总结一下|整理一下|安排一下|创建一|删除|删掉|回复|转发|通知|提交|预约|预订)/.test(
      text,
    ) ||
    /^(?:(?:can|could|would) you )?(?:please )?(?:send|book|buy|delete|share|upload|download|schedule|forward|email|message|order|submit) /i.test(
      text,
    )
  )
    return 'action';
}

export function promisedAction(reply: string) {
  const text = sentence(reply);
  if (
    /[?？]|没有|还没|尚未|未能|无法|不能|不会|失败|需要|请先|没能|不了|还要|不行|取消|确认后|如果|等你|\b(?:not|can't|cannot|couldn't|won't|haven't|didn't|failed|unable|if)\b/i.test(
      reply,
    )
  )
    return false;
  return (
    /^(?:好[的啊呀吧嘞]?|行[的啊呀吧]?|收到|没问题|交给我[吧啦]?|包在我身上|我来|稍等一下|ok(?:ay)?|sure|on it|done|sent)$/i.test(
      text,
    ) ||
    /稍等|等我一下|交给\s*being|我(?:查|看|处理|做|办|发|整理|安排|搜)一?下/i.test(text) ||
    /(?:我(?:这就|现在|马上|已经|会|先|来|正在|帮你|去|给|刚)|马上|这就|正在|已经)[^。！,，]{0,16}(?:查|看|处理|做|办|找|发|寄|写|整理|安排|总结|创建|通知|联系|提交|转|订|买|搜|预定|修改|更新|删除|保存|搞定|执行|开始|交给)/.test(
      text,
    ) ||
    /(?:已|刚)(?:提交|发送|处理|安排|转交|受理|派发|通知)|(?:发|发送|提交|通知|处理|修改|转发|安排|办|做|查|写|整理|删|买|订)(?:好了|完了|过了|成功|妥了)|发出去了|发过去了|发给.{1,12}了|搞定了|办成了|完成了/.test(
      text,
    ) ||
    /\b(?:i['’]ll|i will|i['’]ve|i have|let me|i['’]m|i am|i) (?:just |already |go |now )?(?:send|sent|book|submit|start|check|handle|arrange|do|done|finish|take care|taking care|process|working on|look up|forward|schedule|delete|order|notify|email|update)\w*\b/i.test(
      text,
    )
  );
}
