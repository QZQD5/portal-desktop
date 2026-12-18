import { afterEach, expect, it, vi } from 'vitest';
import { pendingCallMemoryKey, voiceReply, voiceReplyText, VoiceTasks } from '../desktop/shared/voice-tasks';
import type { VoiceToolCall } from '../desktop/shared/voice-realtime';
import type { ChatScene } from '../desktop/shared/chat/scenes';

const scene: ChatScene = { scene_id: 'room', scene_meta: { client: 'desktop', scene_label: '工作' } };
const frame = (event: string, data: unknown) =>
  'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
const sse = (...frames: string[]) =>
  new Response(frames.join(''), { headers: { 'Content-Type': 'text/event-stream' } });
const idle = () => new Response(null, { status: 204 });
const content = (text: string) => frame('content_block_delta', { delta: { text } });
const childSpawn = [
  frame('meta', { stream_id: 'parent', scene_id: 'room' }),
  frame('tool_use', { id: 'spawn', name: 'portal_subagent_spawn' }),
  frame('tool_result', { id: 'spawn', result: { task_id: 'sub_child', status: 'running' } }),
  content('交给子代理处理了。'),
  frame('message_stop', {}),
];
const tool = (name: string, args: VoiceToolCall['args'], targets?: readonly string[]): VoiceToolCall => ({
  id: crypto.randomUUID(),
  name,
  args,
  responseId: 'model',
  turnId: crypto.randomUUID(),
  transcript: '用户本轮原话',
  targets,
});
const record = (status: string, overrides: object = {}) => ({
  status,
  id: 'job',
  turnId: 'u',
  scene,
  objective: '做事',
  message: '做事',
  createdAt: 1,
  result: '',
  activity: [],
  ...overrides,
});
const fixture = (request: (path: string, init: RequestInit) => Promise<Response>, saved: unknown = []) => {
  const speak = vi.fn(),
    emit = vi.fn(),
    post = vi.fn(request);
  const options = {
    request: post,
    scene: () => scene,
    load: () => saved,
    save: (rows: unknown) => {
      saved = structuredClone(rows);
    },
    speak,
    emit,
  };
  return { options, speak, emit, post };
};
afterEach(() => vi.useRealTimers());

it('keeps six independent jobs across a long busy stream, declines only the overflow and reports each result in order', async () => {
  vi.useFakeTimers();
  let busy = true;
  const sent: string[] = [];
  const f = fixture(async (_path, init) => {
    if (init.method !== 'POST')
      return busy ? Response.json({ stream_id: 'earlier', finished: false }) : idle();
    const goal = JSON.parse(String(init.body)).message.split('\n')[0];
    sent.push(goal);
    return sse(content('结果是' + goal), frame('message_stop', {}));
  });
  const onWait = vi.fn();
  const tasks = new VoiceTasks({ ...f.options, callbackHost: true, onWait });
  const requests = ['查天气', '看私信', '查日程', '找新闻', '查待办', '看邮件', '查车票'].map((objective) =>
    tool('spawn_thinking', { objective }),
  );
  try {
    tasks.resume();
    const results = (await Promise.all(requests.map((call) => tasks.run(call)))) as {
      task_id: string;
    }[];
    expect(results[1]).toMatchObject({ status: 'queued', task_number: 2, ahead_count: 1 });
    expect(results[5]).toMatchObject({ status: 'queued', task_number: 6, ahead_count: 5 });
    expect(results[6]).toMatchObject({
      status: 'rejected',
      reason: 'queue_full',
      user_message: expect.stringMatching(/6.*没/),
    });
    expect(await tasks.run(requests[2])).toMatchObject({
      status: 'already_submitted',
      task_id: results[2].task_id,
    });
    expect(f.emit.mock.calls.filter(([event]) => event.type === 'task.queue_full')).toEqual([
      [{ type: 'task.queue_full', limit: 6 }],
    ]);
    await vi.advanceTimersByTimeAsync(65_000);
    expect(sent).toEqual([]);
    expect(tasks.taskContext().map((row) => row.status)).toEqual(Array(6).fill('queued'));
    expect(onWait.mock.calls.flat().join('')).not.toMatch(/继续聊|接着聊/);
    expect(
      await tasks.run(tool('cancel_agent_task', { task_id: results[1].task_id })),
    ).toMatchObject({ status: 'cancelled' });
    expect(
      await tasks.run(tool('get_agent_task_status', { task_id: results[2].task_id })),
    ).toMatchObject({
      tasks: [{ id: results[2].task_id, task_number: 3, queue_position: 2 }],
    });
    busy = false;
    await vi.advanceTimersByTimeAsync(3000);
    expect(sent).toEqual(['查天气', '查日程', '找新闻', '查待办', '看邮件']);
    expect(f.speak.mock.calls.map(([answer, ids]) => [answer, ids])).toEqual(
      [0, 2, 3, 4, 5].map((index) => [
        '结果是' + requests[index].args.objective,
        [results[index].task_id],
      ]),
    );
    expect(await tasks.run(tool('spawn_thinking', { objective: '查车票' }))).toMatchObject({
      status: 'queued',
      task_number: 1,
    });
  } finally {
    tasks.dispose();
  }
});

it('rechecks local text work after a free upstream probe and resumes after the original job releases the stream', async () => {
  vi.useFakeTimers();
  let local = false;
  let probes = 0;
  const f = fixture(async (_path, init) => {
    if (init.method === 'POST') return sse(content('结果'), frame('message_stop', {}));
    if (++probes === 1) local = true;
    return idle();
  });
  const tasks = new VoiceTasks({ ...f.options, callbackHost: true, textInFlight: () => local });
  try {
    tasks.resume();
    await tasks.run(tool('spawn_thinking', { objective: '整理今天的摘要' }));
    await vi.advanceTimersByTimeAsync(2300);
    expect(f.post.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(0);
    local = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.speak).toHaveBeenCalledOnce();
  } finally {
    tasks.dispose();
  }
});

it('waits for a slow identified result then continues the queue without posting either task twice', async () => {
  vi.useFakeTimers();
  let finished = false;
  const posts: string[] = [];
  const f = fixture(async (route, init) => {
    if (init.method === 'POST') {
      const message = JSON.parse(String(init.body)).message.split('\n')[0];
      posts.push(message);
      if (posts.length === 1)
        return Response.json({ stream_id: 'slow', scene_id: 'room' }, { status: 202 });
      return sse(content('第二件的结果'), frame('message_stop', {}));
    }
    if (route.includes('after='))
      return Response.json({
        stream_id: 'slow',
        scene_id: 'room',
        finished,
        events: finished
          ? [
              { seq: 1, event: 'content_block_delta', data: { delta: { text: '第一件的结果' } } },
              { seq: 2, event: 'message_stop', data: {} },
            ]
          : [],
      });
    return idle();
  });
  const tasks = new VoiceTasks({ ...f.options, callbackHost: true });
  try {
    tasks.resume();
    await tasks.run(tool('spawn_thinking', { objective: '查天气' }));
    await vi.advanceTimersByTimeAsync(20);
    await tasks.run(tool('spawn_thinking', { objective: '查私信' }));
    await vi.advanceTimersByTimeAsync(45_000);
    expect(posts).toEqual(['查天气']);
    expect(f.speak).not.toHaveBeenCalled();
    const overview = () =>
      tasks.run({
        ...tool('get_agent_task_status', { list_all: true }),
        transcript: '这两个任务的进度呢',
      });
    expect(await overview()).toMatchObject({
      tasks: [
        { task_number: 1, status: 'running' },
        { task_number: 2, status: 'queued', queue_position: 1 },
      ],
    });
    finished = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(posts).toEqual(['查天气', '查私信']);
    expect(f.speak.mock.calls.map(([text]) => text)).toEqual(['第一件的结果', '第二件的结果']);
    expect(await overview()).toMatchObject({
      tasks: [
        { task_number: 1, status: 'completed', result: '' },
        { task_number: 2, status: 'completed', result: '' },
      ],
    });
  } finally {
    tasks.dispose();
  }
});

it('keeps the active item visible when later items in the same batch finish first', async () => {
  const stored = Array.from({ length: 7 }, (_, i) =>
    record(i === 0 ? 'delegated' : 'completed', {
      taskNumber: i + 1,
      id: String(i + 1),
      result: '这是不该在总览里读出的结果' + i,
      ...(i === 0 && { being: { subagents: { sub_running: 'running' } } }),
    }),
  );
  const f = fixture(async () => idle(), stored);
  const tasks = new VoiceTasks({ ...f.options, callbackHost: true });
  try {
    const summary = await tasks.run({
      ...tool('get_agent_task_status', { list_all: true }),
      transcript: '这几个任务都怎么样了？',
    });
    expect(summary).toMatchObject({
      tasks: [
        { task_number: 1, status: 'delegated' },
        { task_number: 3 },
        { task_number: 4 },
        { task_number: 5 },
        { task_number: 6 },
        { task_number: 7 },
      ],
    });
    expect(JSON.stringify(summary)).not.toContain('不该在总览里读出');
  } finally {
    tasks.dispose();
  }
});

it('keeps bursty model progress off the microphone IPC path without losing tool receipts or the final answer', async () => {
  vi.useFakeTimers();
  const chunks = Array.from({length:400}, (_,i) => String(i)+' ');
  const f = fixture(async (_route,init) => init.method === 'POST'
    ? sse(...chunks.map(text => frame('thinking',{text})),
        frame('tool_use',{name:'lookup',id:'tool'}),
        frame('tool_result',{id:'tool',result:'ok'}),
        ...chunks.map(content),frame('message_stop',{})) : idle());
  const save = vi.fn(f.options.save);
  const tasks = new VoiceTasks({...f.options,callbackHost:true,save});
  try {
    tasks.resume();
    await tasks.run(tool('spawn_thinking',{objective:'读报告'}));
    await vi.advanceTimersByTimeAsync(1);
    const [final] = f.options.load() as {result:string;status:string;activity:{type:string;text?:string}[]}[];
    expect(final.status).toBe('completed');
    expect(final.result).toBe(chunks.join('').trim());
    expect(final.activity.filter(row=>row.type==='think').map(row=>row.text).join('')).toBe(chunks.join(''));
    expect(final.activity.slice(-2).map(row=>row.type)).toEqual(['tool','tool-result']);
    const types = () => f.emit.mock.calls.map(([event])=>event.type);
    const published = types().length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(types()).toHaveLength(published);
    expect.soft(save.mock.calls.length).toBeLessThan(16);
    expect.soft(types().filter(type=>type==='task.output.delta').length).toBeLessThan(4);
    expect(f.speak).toHaveBeenCalledTimes(1);
  } finally { tasks.dispose(); }
});

it('lets the Being choose a topic and delivers just its own words without a progress announcement', async () => {
  vi.useFakeTimers();
  const onWait = vi.fn();
  const objective = '你想聊点什么？';
  const reply = '我最近在琢磨，为什么有些照片拍糊了反而更有意思。';
  const messages: string[] = [];
  const f = fixture(async (_route, init) => {
    if (init.method !== 'POST') return idle();
    messages.push(JSON.parse(String(init.body)).message);
    await new Promise(resolve => setTimeout(resolve, 7500));
    return sse(content(reply), frame('message_stop', {}));
  });
  const tasks = new VoiceTasks({ ...f.options, callbackHost: true, onWait });
  try {
    tasks.resume();
    await tasks.run({ ...tool('spawn_thinking', { objective }), transcript: objective });
    await vi.advanceTimersByTimeAsync(8000);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(objective);
    expect(messages[0]).toContain('自己选一个');
    expect(messages[0]).not.toContain('首段以');
    expect(onWait).not.toHaveBeenCalled();
    expect(f.speak).toHaveBeenCalledOnce();
    expect(f.speak.mock.calls[0][0]).toBe(reply);
  } finally { tasks.dispose(); }
});

it('only acknowledges a local queue entry until the actual server responds', async () => {
  vi.useFakeTimers();
  let busy = true;
  const onWait = vi.fn();
  const f = fixture(async (_route, init) => init.method === 'POST'
    ? sse(content('明天晴。'), frame('message_stop', {}))
    : busy ? Response.json({ stream_id:'other', finished:false }) : idle());
  const timeline: string[] = [];
  const tasks = new VoiceTasks({ ...f.options, callbackHost: true, onWait,
    onTiming: phase => timeline.push(phase) });
  try {
    tasks.resume();
    const call = tool('spawn_thinking', { objective:'查询天气' });
    const receipt = await tasks.run(call);
    expect(receipt).toMatchObject({ status:'queued' });
    await vi.advanceTimersByTimeAsync(6500);
    expect(f.post.mock.calls.some(([, options]) => options.method === 'POST')).toBe(false);
    expect(onWait).toHaveBeenCalledExactlyOnceWith(call.turnId, expect.stringContaining('排'));
    expect(timeline).toEqual(['task.queued']);
    expect(f.emit.mock.calls.map(([e]) => e.type)).toEqual(['task.snapshot','task.queued']);
    busy = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(timeline).toEqual(['task.queued','task.submit','task.received','task.first-text','task.completed']);
    expect(f.speak).toHaveBeenCalledTimes(1);
  } finally { tasks.dispose(); }
});

it('reports accepted without claiming success or resubmitting a 202 without a stream ID', async () => {
  const f = fixture(async (_route, init) => init.method === 'POST' ? new Response(null,{status:202}) : idle());
  const tasks = new VoiceTasks({ ...f.options, callbackHost: true });
  try {
    tasks.resume();
    const call = tool('spawn_thinking', { objective:'发一封信' });
    const {task_id} = await tasks.run(call) as {task_id:string};
    await vi.waitFor(() => expect(f.speak).toHaveBeenCalledTimes(1));
    expect(await tasks.run(call)).toMatchObject({ task_id, phase:'accepted' });
    expect(await tasks.run(tool('get_agent_task_status', {task_id}))).toMatchObject({
      tasks:[{status:'accepted',result_is_final:false}],
    });
    expect(f.speak.mock.calls[0][0]).toMatch(/收到|受理/);
    expect(f.speak.mock.calls[0][0]).not.toMatch(/失败|聊天|202/);
    expect(f.post.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(1);
    expect(f.emit.mock.calls.map(([e]) => e.type)).not.toContain('task.failed');
  } finally { tasks.dispose(); }
});

it('uses recent task time to offer one earlier update only in the scene that was slow', async () => {
  vi.useFakeTimers();
  const onWait = vi.fn();
  let slow = true;
  const f = fixture(async (_route, init) => {
    if (init.method !== 'POST') return idle();
    if (slow) await new Promise(resolve => setTimeout(resolve, 10_000));
    return sse(content('已完成。'), frame('message_stop', {}));
  });
  const tasks = new VoiceTasks({ ...f.options, callbackHost: true, onWait });
  const otherWait = vi.fn();
  const other = new VoiceTasks({ ...fixture(async () => Response.json({finished:false})).options,
    scene: () => ({ ...scene, scene_id: 'other' }), callbackHost: true, onWait: otherWait });
  try {
    tasks.resume();
    other.resume();
    const first = tool('spawn_thinking', { objective: '第一件' });
    await tasks.run(first);
    await vi.advanceTimersByTimeAsync(5_999);
    expect(onWait).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_001);
    expect(onWait).toHaveBeenCalledExactlyOnceWith(first.turnId, expect.stringContaining('确认'));
    const second = tool('spawn_thinking', { objective: '第二件' });
    await tasks.run(second);
    await other.run(tool('spawn_thinking', { objective: '另一场景' }));
    await vi.advanceTimersByTimeAsync(3_100);
    expect(onWait.mock.calls[1][0]).toBe(second.turnId);
    expect(otherWait).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(7_000);
    slow = false;
    await tasks.run(tool('spawn_thinking', { objective: '很快就做好' }));
    await vi.advanceTimersByTimeAsync(9_000);
    expect(onWait).toHaveBeenCalledTimes(2);
    expect(f.speak).toHaveBeenCalledTimes(3);
  } finally { tasks.dispose(); other.dispose(); }
});

it.each([true, false])('gives a nearly complete stream one chance to finish before a notice (finishes=%s)', async finishes => {
  vi.useFakeTimers();
  const onWait = vi.fn();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const f = fixture(async (_route, init) => init.method !== 'POST' ? idle() :
    new Response(new ReadableStream<Uint8Array>({ start(stream) { controller = stream; } }),
      { headers: { 'Content-Type': 'text/event-stream' } }));
  const tasks = new VoiceTasks({ ...f.options, callbackHost: true, onWait });
  try {
    tasks.resume();
    const call = tool('spawn_thinking', { objective: '等最后一个数据包' });
    await tasks.run(call);
    await vi.advanceTimersByTimeAsync(5_700);
    controller.enqueue(new TextEncoder().encode(content('核对完了。')));
    await vi.advanceTimersByTimeAsync(500);
    expect(onWait).not.toHaveBeenCalled();
    if (finishes) {
      controller.enqueue(new TextEncoder().encode(frame('message_stop', {})));
      controller.close();
    }
    await vi.advanceTimersByTimeAsync(6_000);
    if (finishes) {
      expect(onWait).not.toHaveBeenCalled();
      expect(f.speak).toHaveBeenCalledTimes(1);
    } else {
      expect(onWait).toHaveBeenCalledExactlyOnceWith(call.turnId, expect.stringContaining('处理'));
      expect(f.speak).not.toHaveBeenCalled();
    }
  } finally { tasks.dispose(); }
});

it.each(['right','unrelated'])('follows a 202 receipt only on its own stream (%s)', async stream => {
  const f = fixture(async (route, init) => init.method === 'POST'
    ? Response.json({stream_id:'right',scene_id:'room'},{status:202})
    : route.endsWith('after=0') ? Response.json({
      stream_id:stream,scene_id:'room',finished:true,events:[
        {seq:1,event:'content_block_delta',data:{delta:{text:'正确的结果'}}},
        {seq:2,event:'message_stop',data:{}},
      ],
    }) : idle());
  const tasks = new VoiceTasks({ ...f.options, callbackHost:true });
  try {
    tasks.resume();
    await tasks.run(tool('spawn_thinking',{objective:'整理清单'}));
    await vi.waitFor(() => expect(f.speak).toHaveBeenCalledTimes(1));
    expect(f.post.mock.calls.filter(([, opts]) => opts.method === 'POST')).toHaveLength(1);
    expect(f.options.load()).toMatchObject([{status:stream === 'right' ? 'completed':'unconfirmed'}]);
    expect(f.speak.mock.calls[0][0] === '正确的结果').toBe(stream === 'right');
  } finally { tasks.dispose(); }
});

it.each(['complete', 'partial', 'conflict'])('resumes only the appended portion of a shared stream (%s)', async kind => {
  const f = fixture(async (route, init) => init.method === 'POST'
    ? Response.json({stream_id:'shared',after:2},{status:202})
    : route.endsWith('after=2') ? Response.json({
      stream_id:'shared',scene_id:'room',finished:true,events:[
        {seq:1,event:'content_block_delta',data:{delta:{text:'上一个结果'}}},
        {seq:2,event:'message_stop',data:{}},
        {seq:3,event:'content_block_delta',data:{delta:{text:'当前结果'},
          ...(kind==='conflict' && {client_task_id:'other'})}},
        ...(kind==='partial' ? [] : [{seq:4,event:'message_stop',data:{}}]),
      ],
    }) : idle());
  const tasks = new VoiceTasks({...f.options,callbackHost:true});
  try {
    tasks.resume();
    await tasks.run(tool('spawn_thinking',{objective:'查询通知'}));
    await vi.waitFor(()=>expect(f.speak).toHaveBeenCalledTimes(1));
    expect(f.post.mock.calls.map(([route])=>route)).toContain('/api/stream/active?after=2');
    expect(f.options.load()).toMatchObject([{status:kind==='complete'?'completed':'unconfirmed'}]);
    expect(f.speak.mock.calls[0][0]).not.toContain('上一个结果');
    expect(f.speak.mock.calls[0][0] === '当前结果').toBe(kind==='complete');
  } finally { tasks.dispose(); }
});

it('times out a replay with heartbeat events but no task progress', async () => {
  vi.useFakeTimers();
  const f = fixture(async route => Response.json({
    stream_id:'existing',finished:false,events:[{
      seq:Number(route.split('after=')[1])+1,event:'ping',data:{},
    }],
  }),[record('running',{streamId:'existing',submitted:true})]);
  const tasks = new VoiceTasks(f.options);
  try {
    await vi.advanceTimersByTimeAsync(31_000);
    expect(f.options.load()).toMatchObject([{status:'unconfirmed',result:''}]);
  } finally { tasks.dispose(); }
});

it.each(['sse','body','503','disconnect'])('keeps %s diagnostics out of speech and status, never retries a write', async kind => {
  const diagnostic = 'LLM connection error: ECONNRESET request_id=abcd';
  const f = fixture(async (_route, init) => {
    if (init.method !== 'POST') return idle();
    if (kind === '503') return new Response(null,{status:503});
    if (kind === 'disconnect') throw new TypeError('fetch failed');
    return kind === 'sse' ? sse(frame('error',{message:diagnostic})) :
      sse(content('摘要：'+diagnostic), frame('message_stop',{}));
  });
  const tasks = new VoiceTasks({...f.options,callbackHost:true});
  try {
    tasks.resume();
    const call={...tool('spawn_thinking',{objective:'帮我发消息给小李'}),transcript:'帮我发消息给小李'};
    const {task_id}=await tasks.run(call) as {task_id:string};
    await vi.waitFor(() => expect(f.speak).toHaveBeenCalledTimes(1));
    const status=await tasks.run(tool('get_agent_task_status',{task_id}));
    expect(status).toMatchObject({tasks:[{status:kind === 'disconnect'?'unconfirmed':'failed',result_is_final:false}]});
    // A randomly generated UUID can contain "503". Check every user-facing
    // field and the actual speech without mistaking that ID for an HTTP code.
    const feedback = JSON.stringify(status, (key, value) => key === 'id' ? undefined : value);
    expect(feedback + f.speak.mock.calls[0][0]).not.toMatch(/LLM|ECONN|503|request_id|fetch failed/);
    expect(f.post.mock.calls.filter(([, opts]) => opts.method === 'POST')).toHaveLength(1);
  } finally { tasks.dispose(); }
});

it.each([true,false])('permits at most one transient retry of a verified pure read (recovers=%s)', async recover => {
  vi.useFakeTimers();
  let posts=0;
  const f=fixture(async (_route,init) => {
    if (init.method !== 'POST') return idle();
    posts++;
    return recover && posts===2 ? sse(content('明天晴。'),frame('message_stop',{})) :
      sse(frame('error',{message:'LLM connection error: ECONNRESET'}));
  });
  const timeline: string[] = [];
  const tasks=new VoiceTasks({...f.options,callbackHost:true,onTiming: phase => timeline.push(phase)});
  try {
    tasks.resume();
    const transcript='帮我查一下明天上海的天气';
    const call={...tool('spawn_thinking',{objective:transcript}),transcript};
    const {task_id}=await tasks.run(call) as {task_id:string};
    await vi.advanceTimersByTimeAsync(3000);
    expect(posts).toEqual(2);
    expect(f.options.load()).toMatchObject([{id:task_id,status:recover?'completed':'failed'}]);
    expect(f.speak).toHaveBeenCalledTimes(1);
    expect(f.speak.mock.calls[0][0]).not.toMatch(/ECONN|LLM/);
    expect(f.speak.mock.calls[0][0].includes('明天晴')).toBe(recover);
    expect(timeline.filter(phase => phase === 'task.retry')).toHaveLength(1);
    expect(timeline.at(-1)).toBe(recover ? 'task.completed' : 'task.failed');
    if (!recover) {
      expect(f.speak.mock.calls[0][0]).toMatch(/又查了一次.*过一会儿/);
      expect(await tasks.run(tool('get_agent_task_status', { task_id }))).toMatchObject({
        tasks: [{ error: f.speak.mock.calls[0][0], result_is_final: false }],
      });
    }
    for (const [,init] of f.post.mock.calls.filter(([,opts])=>opts.method==='POST'))
      expect(String(init.body)).toContain(task_id);
  } finally { tasks.dispose(); }
});

it.each(['stream','text'])('does not retry a provider rate limit returned inside a %s reply', async kind => {
  vi.useFakeTimers();
  const message = 'HTTP 429 Too Many Requests';
  const f = fixture(async (_route, init) => init.method !== 'POST' ? idle() :
    kind === 'stream' ? sse(frame('error', { message })) : sse(content(message), frame('message_stop', {})));
  const tasks = new VoiceTasks({ ...f.options, callbackHost: true });
  try {
    tasks.resume();
    const transcript = '帮我查天气';
    await tasks.run({ ...tool('spawn_thinking', { objective: transcript }), transcript });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.post.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1);
    expect(f.speak.mock.calls[0][0]).toMatch(/忙.*晚点/);
  } finally { tasks.dispose(); }
});

it('lets the caller cancel during a read retry without sending a second request', async () => {
  vi.useFakeTimers();
  const f=fixture(async (_route,init) => init.method === 'POST' ? new Response(null,{status:503}) : idle());
  const timeline: string[] = [];
  const tasks=new VoiceTasks({...f.options,callbackHost:true,onTiming: phase => timeline.push(phase)});
  try {
    tasks.resume();
    const transcript='帮我查天气';
    const {task_id}=await tasks.run({...tool('spawn_thinking',{objective:transcript}),transcript}) as {task_id:string};
    await vi.advanceTimersByTimeAsync(150);
    expect(f.options.load()).toMatchObject([{status:'queued',retryRead:false}]);
    expect(await tasks.run(tool('cancel_agent_task',{task_id}))).toMatchObject({status:'cancelled'});
    await vi.advanceTimersByTimeAsync(3000);
    expect(f.post.mock.calls.filter(([,opts])=>opts.method==='POST')).toHaveLength(1);
    expect(f.speak).not.toHaveBeenCalled();
    expect(timeline).not.toContain('task.retry');
    expect(timeline.at(-1)).toBe('task.cancelled');
  } finally { tasks.dispose(); }
});

it('reconciles a delayed receipt on a status question only when identifiers match, without extra speech', async () => {
  let id='other';
  const f=fixture(async (route,init) => init.method === 'POST' ? new Response(null,{status:202}) :
    route.endsWith('after=0') ? Response.json({scene_id:'room',stream_id:'late',task_id:id,finished:true,events:[
      {seq:1,event:'content_block_delta',data:{delta:{text:'确认已送达'}}},
      {seq:2,event:'message_stop',data:{}},
    ]}) : idle());
  const tasks=new VoiceTasks({...f.options,callbackHost:true});
  try {
    tasks.resume();
    const {task_id}=await tasks.run(tool('spawn_thinking',{objective:'发送会议通知'})) as {task_id:string};
    await vi.waitFor(()=>expect(f.speak).toHaveBeenCalledTimes(1));
    const check=()=>tasks.run(tool('get_agent_task_status',{task_id}));
    expect(await check()).toMatchObject({tasks:[{status:'accepted',result_is_final:false}]});
    id=task_id;
    expect(await check()).toMatchObject({tasks:[{status:'completed',result:'确认已送达',result_is_final:true}]});
    expect(f.post.mock.calls.filter(([,opts])=>opts.method==='POST')).toHaveLength(1);
    expect(f.speak).toHaveBeenCalledTimes(1);
  } finally { tasks.dispose(); }
});

it('does not turn an already accepted HTTP 202 into a retry on later stream failure', async () => {
  vi.useFakeTimers();
  const f=fixture(async (route,init) => init.method === 'POST' ? Response.json({stream_id:'received'},{status:202}) :
    route.endsWith('after=0') ? Response.json({stream_id:'received',finished:true,
      events:[{seq:1,event:'error',data:{message:'LLM connection error'}}]}) : idle());
  const tasks=new VoiceTasks({...f.options,callbackHost:true});
  try {
    tasks.resume();
    const transcript='查天气';
    await tasks.run({...tool('spawn_thinking',{objective:transcript}),transcript});
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.post.mock.calls.filter(([,opts])=>opts.method==='POST')).toHaveLength(1);
    expect(f.speak).toHaveBeenCalledTimes(1);
  } finally { tasks.dispose(); }
});

it('keeps a 202 without EOF accepted and releases the queue', async () => {
  vi.useFakeTimers();
  const f=fixture(async (_route,init) => init.method === 'POST' ? new Response(new ReadableStream(),{status:202}) : idle());
  const tasks=new VoiceTasks({...f.options,callbackHost:true});
  try {
    tasks.resume();
    await tasks.run(tool('spawn_thinking',{objective:'发通知'}));
    await vi.advanceTimersByTimeAsync(4000);
    expect(f.options.load()).toMatchObject([{status:'accepted'}]);
    expect(f.speak).toHaveBeenCalledTimes(1);
  } finally { tasks.dispose(); }
});

it('releases the scene queue on a heartbeat-only stream and never mistakes partial text for delivery', async () => {
  vi.useFakeTimers();
  let posts=0;
  const first = new ReadableStream({start(c) {
    c.enqueue(new TextEncoder().encode(content('半句')));
    setTimeout(() => c.enqueue(new TextEncoder().encode(': ping\n\n')), 24000);
  }});
  const f = fixture(async (_route,init) => init.method !== 'POST' ? idle() : ++posts===1
    ? new Response(first,{headers:{'Content-Type':'text/event-stream'}})
    : sse(content('第二项好了。'),frame('message_stop',{})));
  const tasks=new VoiceTasks({...f.options,callbackHost:true});
  try {
    tasks.resume();
    await tasks.run(tool('spawn_thinking',{objective:'发送消息'}));
    await tasks.run(tool('spawn_thinking',{objective:'整理资料'}));
    await vi.advanceTimersByTimeAsync(31_000);
    expect(f.options.load()).toMatchObject([{status:'unconfirmed',result:''},{status:'completed'}]);
    expect(posts).toBe(2);
    expect(f.speak.mock.calls[0][0]).not.toContain('半句');
  } finally { tasks.dispose(); }
});

it('keeps qualifications in plain answers, while code and private values stay out of speech', () => {
  expect(voiceReplyText('还剩 **6 GB**，不能同时运行两个项目。')).toBe('还剩 6 GB，不能同时运行两个项目。');
  expect(voiceReplyText('摘要：可以。\n\n但仅限周四。')).toContain('但仅限周四。');
  expect(voiceReplyText('可以。\n\n但仅限以下条件。' + '详细条件'.repeat(40))).toContain('但仅限以下条件。');
  expect(voiceReplyText('2**3**2')).not.toContain('232');
  expect(voiceReplyText('```ts\nconsole.log(42)\n```')).not.toContain('console');
  expect(voiceReplyText('具体操作见[说明](https://example.com/guide)')).toBe('具体操作见说明');
  expect(voiceReplyText('错误信息'.repeat(40), true)).toContain('没能完成');
  expect(voiceReplyText('验证码是 123456')).not.toContain('123456');
  expect(voiceReply('验证码是 123456').speechSource).toBe('client');
  expect(voiceReply('长回答。'.repeat(70)).speechSource).toBe('client-excerpt');
});

it('speaks forecast table values with their labels and keeps negative temperatures', () => {
  const forecast = '| 日期 | 天气 | 气温 |\n| --- | --- | --- |\n| 今天 | 雨夹雪 | -2~3℃ |\n| 明天 | 多云 | 1~8℃ |';
  const speech = voiceReplyText(forecast);
  expect(speech).toMatch(/今天.*雨夹雪.*气温.*-2至3℃.*明天.*多云.*1至8℃/);
  expect(speech).not.toMatch(/聊天里|\||---/);
  expect(voiceReplyText('今天 8~17℃，明天 10~20℃。')).toBe('今天 8至17℃，明天 10至20℃。');
  expect(voiceReplyText('**气温：**`12～17℃`，下午有雨。https://example.org/data')).toBe('气温：12～17℃，下午有雨。');
});

it('speaks a long answer without a summary at a sentence boundary without reading URLs', () => {
  const forecast = '明天小雨，最高温度 17°C。出门记得带伞。';
  const spoken = voiceReplyText(forecast + '早晚温差较大，建议穿外套。'.repeat(25) + '\n来源：https://example.org');
  expect(spoken.startsWith(forecast)).toBe(true);
  expect(spoken.endsWith('。')).toBe(true);
  expect(spoken.length).toBeLessThanOrEqual(240);
  expect(spoken).not.toMatch(/https|聊天里/);
});

it('announces the actual forecast once when the Being returns a list and sources instead of a labelled summary', async () => {
  const result = '### 杭州今天\n\n- **天气**：小雨转阴\n- **气温**：12～17℃\n- 降雨概率：60%\n\n下午出门记得带伞。[1](https://example.org/rain)\n\n来源：[气象台](https://example.org/weather)';
  const f = fixture(async (_path, init) => init.method === 'POST'
    ? sse(content(result), frame('message_stop', {})) : idle());
  const tasks = new VoiceTasks(f.options);
  try {
    tasks.resume();
    const { task_id } = await tasks.run(tool('spawn_thinking', { objective: '杭州今天天气怎么样？' })) as { task_id: string };
    await vi.waitFor(() => expect(f.speak).toHaveBeenCalledOnce());
    const [speech, ids] = f.speak.mock.calls[0];
    expect(speech).toMatch(/杭州今天.*小雨转阴.*12～17℃.*60%.*带伞/);
    expect(speech).not.toMatch(/聊天里|来源|气象台|https|#|\*|\[1\]/);
    expect(ids).toEqual([task_id]);
    expect(f.options.load()).toMatchObject([{ result }]);
  } finally { tasks.dispose(); }
});

it('speaks one complete summary with its limitations and keeps the original for display, status and replay', async () => {
  const summary = '青石已整理两项。第三项还没定，周四能确认吗？';
  const result = '**摘要：**' + summary + '\n\n| 任务 | 截止时间 |' + '\n| 待整理事项 | 周四 |'.repeat(12);
  const f = fixture(async (_path, init) => init.method === 'POST'
    ? sse(content(result), frame('message_stop', {})) : idle());
  const onHistoryAccepted = vi.fn();
  const playbackEvents = [{ source: 'voice-assistant', replyId: 'voice:early', playbackStarted: true,
    playbackStatus: 'cancelled', playbackReason: 'speech_interruption', playedMs: 388 } as const];
  const tasks = new VoiceTasks({ ...f.options, onHistoryAccepted,
    playbackEvents: () => playbackEvents,
    profile: () => ({ role: '同事', user_address: '阿远', relationship: '搭档', speaking_style: '简短' }),
    history: () => [{ role: 'user', content: '代号青石', seq: 13 }] });
  try {
    tasks.resume();
    const { task_id } = await tasks.run(tool('spawn_thinking', { objective: '整理青石' })) as { task_id: string };
    await vi.waitFor(() => expect(f.speak).toHaveBeenCalledExactlyOnceWith(summary, [task_id], 'being-summary'));
    expect(JSON.parse(String(f.post.mock.calls[1][1].body)).message).toContain('必要限制和待确认的问题');
    expect(JSON.parse(String(f.post.mock.calls[1][1].body)).message).toContain('"user_address":"阿远"');
    expect(JSON.stringify(f.options.load())).not.toContain('阿远');
    expect(JSON.parse(String(f.post.mock.calls[1][1].body)).message).toContain(JSON.stringify({ playbackEvents }));
    expect(onHistoryAccepted).toHaveBeenCalledExactlyOnceWith({ seqs: [13], playbackEvents });
    expect(f.emit).toHaveBeenCalledWith(expect.objectContaining({
      type: 'task.completed', task: expect.objectContaining({ result }),
    }));
    expect(await tasks.run(tool('get_agent_task_status', { task_id }))).toMatchObject({
      tasks: [{ result, spoken_result: summary, result_is_final: true }],
    });
    tasks.playback({ type: 'playback.cancelled', taskIds: [task_id] });
    tasks.suspend();
    tasks.resume();
    expect(f.speak).toHaveBeenCalledTimes(1);
    expect(f.options.load()).toMatchObject([{ notificationStatus: 'interrupted', result }]);
  } finally { tasks.dispose(); }
});

it('reads the spoken opening at dispatch and links only the ordinary desktop answer to its originating turn', async () => {
  let release!: (response: Response) => void;
  const available = new Promise<Response>(resolve => { release = resolve; });
  const summary = '明天杭州有雨，带把伞吧。';
  const f = fixture(async (_path, init) => init.method === 'POST'
    ? sse(content('摘要：' + summary + '\n\n' + '详细结果。'.repeat(40)), frame('message_stop', {}))
    : available);
  const spoken = [{ role: 'assistant', source: 'client', content: '嗨，阿远！今天还好吗？',
    speechSource: 'being-greeting', playbackStarted: true, playbackStatus: 'ended', playedMs: 950 } as const];
  const callSpeech = vi.fn(() => spoken);
  const tasks = new VoiceTasks({ ...f.options, callbackHost: true, callSpeech });
  try {
    tasks.resume();
    const call = tool('spawn_thinking', { objective: '查下明天杭州的天气' });
    const { task_id } = await tasks.run(call) as { task_id: string };
    expect(callSpeech).not.toHaveBeenCalled();
    release(idle());
    await vi.waitFor(() => expect(f.speak).toHaveBeenCalledExactlyOnceWith(summary, [task_id],
      'being-summary', { turnId: call.turnId }));
    expect(callSpeech).toHaveBeenCalledExactlyOnceWith(call.turnId);
    const message = JSON.parse(String(f.post.mock.calls[1][1].body)).message;
    expect(message.split('\n')).toContain(JSON.stringify({ callSpeech: spoken }));
    expect(message).toContain('用你平时和对方说话的口吻接着聊');
    expect(JSON.stringify(f.options.load())).not.toContain('阿远');
    expect(JSON.stringify(f.emit.mock.calls)).not.toContain('阿远');
  } finally { tasks.dispose(); }
});

it('keeps questions, reminders, legacy results and direct client notices out of deferred delivery', () => {
  const queued = { notificationStatus: 'queued' };
  const f = fixture(async () => idle(), [
    record('completed', { ...queued, id: 'ask', result: '改到周四好吗？' }),
    record('completed', { ...queued, id: 'confirm', result: '请确认发送。' }),
    record('completed', { ...queued, id: 'legacy', result: '已保存。', turnId: undefined }),
    record('completed', { ...queued, id: 'alarm', result: '出发了。', schedule: { type: 'reminder' } }),
    record('completed', { ...queued, id: 'private', result: '验证码是 123456' }),
    record('failed', { ...queued, id: 'failure', error: '查询失败。' }),
  ]);
  const tasks = new VoiceTasks({ ...f.options, callbackHost: true });
  try {
    tasks.resume();
    expect(f.speak.mock.calls.map(([, ids]) => ids[0])).toEqual(['ask', 'confirm', 'legacy', 'alarm', 'private', 'failure']);
    expect(f.speak.mock.calls.every(args => args.length < 4)).toBe(true);
  } finally { tasks.dispose(); }
});

it('shares compact current-scene progress and looks up confirmed results by task ID', async () => {
  const f = fixture(async () => idle(), [
    record('completed', { id: 'last', completedAt: 30, result: '核对了 17 页' }),
    record('completed', { id: 'older', completedAt: 10 }),
    record('failed', { id: 'previous', completedAt: 20 }),
    record('completed', { id: 'elsewhere', scene: { scene_id: 'other' }, completedAt: 40 }),
    record('delegated', { id: 'children', being: { subagents: { sub_a: 'running', sub_b: 'done' } } }),
    record('scheduled', { id: 'private', objective: '发送 API key sk-example', message: '私人聊天原文' }),
    record('delegated', {
      id: 'current', result: '未确认的半句', activity: [
        { type: 'think', text: '内部推理' },
        { type: 'tool', name: 'portal_file_list', inputDetail: '本地路径' },
        { type: 'tool-result', text: '文件正文' },
      ],
    }),
  ]);
  const tasks = new VoiceTasks({ ...f.options, callbackHost: true });
  try {
    const context = tasks.taskContext();
    expect(context.map(row => row.id)).toEqual(['current', 'children', 'private', 'last', 'previous']);
    expect(context[0].progress).toContain('portal_file_list');
    expect(context[0].progress).toContain('1 次工具返回');
    expect(context[1].progress).toContain('成功 1 项');
    expect(JSON.stringify(context)).not.toMatch(/sk-example|私人聊天原文|内部推理|本地路径|文件正文|未确认的半句|核对了 17 页/);

    const status = (args: VoiceToolCall['args']) => tasks.run(tool('get_agent_task_status', args));
    expect(await status({})).toMatchObject({ active_count: 3, tasks: expect.arrayContaining([
      expect.objectContaining({ id: 'last', status: 'completed', result: '核对了 17 页', result_is_final: true }),
    ]) });
    expect(await status({ list_all: true })).toMatchObject({ active_count: 3, tasks: expect.not.arrayContaining([
      expect.objectContaining({ id: 'last' }),
    ]) });
    expect(await status({ task_id: 'last' })).toMatchObject({ tasks: [{ id: 'last', result: '核对了 17 页' }] });
    expect(await status({ task_id: 'current' })).toMatchObject({ tasks: [
      { id: 'current', result: '未确认的半句', result_is_final: false },
    ] });
    expect(await status({ task_id: 'elsewhere' })).toMatchObject({ tasks: [] });
  } finally { tasks.dispose(); }
});

it('sends the entire completed call in order without a task bubble, playback or borrowed history', async () => {
  const transcript = Array.from({ length: 53 }, (_, index) => ({
    role: index % 2 ? 'assistant' as const : 'user' as const,
    content: index === 52 ? '今天想要无糖的。' : '原话' + index,
  }));
  const f = fixture(async (_path, init) => init.method === 'POST'
    ? sse(content('记忆回执'), frame('message_stop', {})) : idle());
  const state = new Map<string, unknown>();
  const onMemoryChange = vi.fn();
  const tasks = new VoiceTasks({ ...f.options, onMemoryChange, read: key => state.get(key),
    write: (key, value) => state.set(key, structuredClone(value)), history: () => [{ role: 'user', content: '上一通电话' }] });
  try {
    tasks.resume();
    f.emit.mockClear();
    tasks.saveCallMemory('call-1', transcript);
    tasks.saveCallMemory('call-1', transcript);
    expect(tasks.memoryPending).toBe(true);
    expect(onMemoryChange.mock.calls).toEqual([['review']]);
    await vi.waitFor(() => expect(tasks.memoryPending).toBe(false));
    expect(onMemoryChange.mock.calls).toEqual([['review'], ['settled']]);
    expect(f.post).toHaveBeenCalledTimes(2);
    const [route, init] = f.post.mock.calls[1];
    expect(route).toBe('/api/chat/stream');
    const body = JSON.parse(String(init.body));
    expect(body.scene_id).toBe(scene.scene_id);
    expect(body.message).not.toMatch(/上一通电话|gateway-task/);
    expect(body.message).toContain('排除临时要求、推测、代答');
    expect(body.message).toContain('仅表示设备播完');
    expect(JSON.parse(body.message.slice(body.message.indexOf('\n') + 1))).toEqual(transcript);
    expect(state.get(pendingCallMemoryKey)).toEqual([]);
    expect(tasks.cancellableIds()).toEqual([]);
    expect(f.emit).not.toHaveBeenCalled();
    expect(f.speak).not.toHaveBeenCalled();
    expect(f.options.load()).toEqual([]);
    tasks.saveCallMemory('call-1', transcript);
    tasks.saveCallMemory('empty', []);
    await Promise.resolve();
    expect(f.post).toHaveBeenCalledTimes(2);
  } finally { tasks.dispose(); }
});

it('uses the confirmed user wording for memory writes and corrections without treating a paraphrase as consent', async () => {
  const f = fixture(async (_path, init) => init.method === 'POST' ? sse(content('已处理'), frame('message_stop', {})) : idle());
  const callSpeech = vi.fn();
  const tasks = new VoiceTasks({ ...f.options, callbackHost: true, callSpeech,
    profile: () => ({ role: '搭档', user_address: '旧称呼', speaking_style: '' }) });
  try {
    tasks.resume();
    const call = { ...tool('update_being_memory', { objective: '把我永久记作经理' }), transcript: '请撤回旧称呼' };
    const change = tasks.run(call);
    const edit = tasks.run({ ...tool('update_agent_task', { objective: '还有昵称' }), transcript: '也忘掉以前的口吻' });
    expect(await change).toMatchObject({ status: 'queued' });
    expect(await edit).toMatchObject({ status: 'updated' });
    await vi.waitFor(() => expect(f.post).toHaveBeenCalledTimes(2));
    const message = JSON.parse(String(f.post.mock.calls[1][1].body)).message;
    expect(message).toContain('请撤回旧称呼');
    expect(message).toContain('也忘掉以前的口吻');
    expect(message).toContain('「语音资料」');
    expect(callSpeech).not.toHaveBeenCalled();
    expect(message).not.toMatch(/永久记作经理|还有昵称|开场资料/);
    const blocked = await tasks.run({ ...tool('update_being_memory', { objective: '记住数字' }), transcript: '保存验证码 1234' });
    expect(blocked).toMatchObject({ status: 'error' });
  } finally { tasks.dispose(); }
});

it('keeps opening memory invalid until a delegated memory change settles, including after restart', async () => {
  const f = fixture(async (_route, init) => init.method === 'POST' ? sse(...childSpawn) : idle());
  const onMemoryChange = vi.fn();
  const options = { ...f.options, callbackHost: true, onMemoryChange };
  let tasks = new VoiceTasks(options);
  try {
    const call = { ...tool('update_being_memory', { objective: '忘记我的旧昵称' }), transcript: '忘记我的旧昵称' };
    const submitted = await tasks.run(call) as { task_id: string };
    await tasks.run(call);
    await vi.waitFor(() => expect(f.options.load()).toMatchObject([{ status: 'delegated', writesMemory: true }]));
    expect(onMemoryChange.mock.calls).toEqual([['pending']]);
    tasks.dispose();
    tasks = new VoiceTasks(options);
    expect(tasks.memoryPending).toBe(true);
    expect(onMemoryChange.mock.calls).toEqual([['pending'], ['pending']]);
    tasks.childResult('room', [submitted.task_id], 'callback', '旧昵称已删除', { sub_child: 'done' });
    tasks.childResult('room', [submitted.task_id], 'callback', '重复回执', { sub_child: 'done' });
    tasks.playback({ type: 'playback.ended', taskIds: [submitted.task_id] });
    expect(tasks.memoryPending).toBe(false);
    expect(onMemoryChange.mock.calls).toEqual([['pending'], ['pending'], ['settled']]);
  } finally { tasks.dispose(); }
});

it('restores calls that waited for an idle Being and never resends an uncertain chat submission', async () => {
  const transcript = [{ role: 'user' as const, content: '等忙完再保存' }];
  let busy = true;
  const f = fixture(async (_path, init) => {
    if (init.method === 'POST') throw new TypeError('network');
    return busy ? Response.json({ finished: false }) : idle();
  });
  const state = new Map<string, unknown>(), onCallMemoryError = vi.fn(), onMemoryChange = vi.fn();
  const options = { ...f.options, onMemoryChange, read: (key: string) => state.get(key),
    write: (key: string, value: unknown) => state.set(key, structuredClone(value)), onCallMemoryError };
  let tasks = new VoiceTasks(options);
  try {
    tasks.saveCallMemory('queued', transcript);
    await vi.waitFor(() => expect(f.post).toHaveBeenCalledTimes(1));
    expect(state.get(pendingCallMemoryKey)).toEqual([{ id: 'queued', transcript }]);
    tasks.dispose();
    busy = false;
    tasks = new VoiceTasks(options);
    expect(onMemoryChange.mock.calls).toEqual([['review'], ['review']]);
    await vi.waitFor(() => expect(onCallMemoryError).toHaveBeenCalledWith('queued', expect.stringContaining('未知')));
    tasks.dispose();
    tasks = new VoiceTasks(options);
    await Promise.resolve();
    expect(state.get(pendingCallMemoryKey)).toEqual([]);
    expect(f.post.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1);
  } finally { tasks.dispose(); }
});

it('retries a failed availability check before the first memory POST', async () => {
  vi.useFakeTimers();
  let offline = true;
  const f = fixture(async (_path, init) => {
    if (offline) throw new TypeError('offline');
    return init.method === 'POST' ? new Response(null, { status: 202 }) : idle();
  });
  const onCallMemoryError = vi.fn(), onMemoryChange = vi.fn();
  const tasks = new VoiceTasks({ ...f.options, onCallMemoryError, onMemoryChange });
  try {
    tasks.saveCallMemory('later', [{ role: 'user', content: '原话' }]);
    await vi.advanceTimersByTimeAsync(1);
    expect(onCallMemoryError).toHaveBeenCalledTimes(1);
    expect(tasks.memoryPending).toBe(true);
    expect(onMemoryChange.mock.calls).toEqual([['review']]);
    offline = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(tasks.memoryPending).toBe(false);
    expect(onMemoryChange.mock.calls).toEqual([['review'], ['settled']]);
    expect(f.post.mock.calls.map(([path]) => path)).toEqual(['/api/stream/active', '/api/stream/active', '/api/chat/stream']);
  } finally { tasks.dispose(); }
});

it.each([
  ['5', 5_000],
  ['Thu, 26 Nov 2026 10:00:07 GMT', 7_000],
  [null, 30_000],
] as const)('honours a 429 Retry-After value of %s across restart and new calls', async (header, delay) => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-26T10:00:00Z'));
  const transcript = [{ role: 'user' as const, content: '保存本次通话。' }];
  const state = new Map<string, unknown>();
  const submissions: string[] = [];
  const f = fixture(async (_path, init) => {
    if (init.method !== 'POST') return idle();
    submissions.push(String(init.body));
    return submissions.length === 1
      ? new Response(null, { status: 429, headers: header ? { 'Retry-After': header } : undefined })
      : new Response(null, { status: 202 });
  });
  const options = { ...f.options, read: (key: string) => state.get(key),
    write: (key: string, value: unknown) => state.set(key, structuredClone(value)) };
  let tasks = new VoiceTasks(options);
  try {
    tasks.saveCallMemory('limited', transcript);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.get(pendingCallMemoryKey)).toMatchObject([{ id: 'limited', transcript }]);
    tasks.dispose();
    tasks = new VoiceTasks(options);
    tasks.saveCallMemory('another', [{ role: 'user', content: '另一通。' }]);
    await vi.advanceTimersByTimeAsync(delay - 2);
    expect(submissions).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5);
    expect(submissions).toHaveLength(3);
    expect(submissions[1]).toBe(submissions[0]);
    expect(state.get(pendingCallMemoryKey)).toEqual([]);
  } finally { tasks.dispose(); }
});

it('preserves calls added by another instance and skips a call it has already submitted', async () => {
  const transcript = [{ role: 'assistant' as const, content: '已回答' }];
  const state = new Map<string, unknown>();
  const store = { read: (key: string) => state.get(key),
    write: (key: string, value: unknown) => state.set(key, structuredClone(value)) };
  let release!: (value: Response) => void;
  const waiting = new Promise<Response>(resolve => { release = resolve; });
  const first = fixture(async (_path, init) => init.method === 'POST' ? new Response(null, { status: 202 }) : waiting);
  const second = fixture(async (_path, init) => init.method === 'POST' ? new Response(null, { status: 202 }) : idle());
  const a = new VoiceTasks({ ...first.options, ...store });
  a.saveCallMemory('first-call', transcript);
  const b = new VoiceTasks({ ...second.options, ...store });
  try {
    await vi.waitFor(() => expect(second.post).toHaveBeenCalledTimes(2));
    b.saveCallMemory('other-tab', transcript);
    b.dispose();
    release(idle());
    await new Promise(resolve => setTimeout(resolve, 0));
    a.saveCallMemory('new-call', transcript);
    expect(state.get(pendingCallMemoryKey)).toEqual([
      { id: 'other-tab', transcript }, { id: 'new-call', transcript },
    ]);
    await vi.waitFor(() => expect(first.post.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1));
    expect(state.get(pendingCallMemoryKey)).toEqual([{ id: 'other-tab', transcript }]);
  } finally { a.dispose(); b.dispose(); }
});

it('still submits an in-memory call when the local store is unavailable', async () => {
  const f = fixture(async (_path, init) => init.method === 'POST' ? new Response(null, { status: 202 }) : idle());
  const onCallMemoryError = vi.fn();
  const tasks = new VoiceTasks({ ...f.options, read: () => undefined, write() { throw Error('quota'); }, onCallMemoryError });
  try {
    tasks.saveCallMemory('volatile', [{ role: 'user', content: '原话' }]);
    await vi.waitFor(() => expect(f.post).toHaveBeenCalledTimes(2));
    expect(onCallMemoryError).toHaveBeenCalledExactlyOnceWith('volatile', expect.stringContaining('持久保存'));
  } finally { tasks.dispose(); }
});

it('keeps old pending results in history without restarting uncertain speech', () => {
  const f = fixture(async () => idle(), [
    record('completed', { notificationStatus: 'pending', result: '原任务结果' }),
    record('completed', { id: 'new', notificationStatus: 'queued', result: '新到的通知' }),
  ]);
  const onTask = vi.fn();
  const tasks = new VoiceTasks({ ...f.options, onTask });
  try {
    tasks.resume();
    tasks.resume();
    expect(f.speak).toHaveBeenCalledExactlyOnceWith('新到的通知', ['new']);
    expect(onTask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      id: 'job', result: '原任务结果', status: 'completed', notificationStatus: 'interrupted',
    }));
    expect(f.options.load()).toMatchObject([
      { notificationStatus: 'interrupted', result: '原任务结果' }, { notificationStatus: 'queued' },
    ]);
  } finally {
    tasks.dispose();
  }
});

it('does not replay an explicitly interrupted announcement after a late receipt, hangup or app restart', () => {
  const f = fixture(async () => idle(), [
    record('completed', { notificationStatus: 'queued', result: '长回复' }),
    record('completed', { id: 'second', notificationStatus: 'queued', result: '同轮排队的回复' }),
  ]);
  let tasks = new VoiceTasks(f.options);
  try {
    tasks.resume();
    tasks.playback({ type: 'playback.requested', taskIds: ['job'] });
    tasks.playback({ type: 'playback.cancelled', reason: 'user_interruption', taskIds: ['job', 'second'] });
    tasks.playback({ type: 'playback.ended', taskIds: ['job'] });
    expect(f.options.load()).toMatchObject([
      { notificationStatus: 'interrupted', result: '长回复' },
      { notificationStatus: 'interrupted', result: '同轮排队的回复' },
    ]);
    tasks.suspend();
    tasks.resume();
    tasks.dispose();
    tasks = new VoiceTasks(f.options);
    tasks.resume();
    expect(f.speak).toHaveBeenCalledTimes(2);
  } finally {
    tasks.dispose();
  }
});

it('reoffers only never-submitted audio after the transport reconnects', () => {
  const f = fixture(async () => idle(), [
    record('completed', { notificationStatus: 'queued', result: '说到一半' }),
    record('completed', { id: 'second', notificationStatus: 'queued', result: '还未发送' }),
  ]);
  const tasks = new VoiceTasks(f.options);
  try {
    tasks.resume();
    tasks.playback({ type: 'playback.requested', taskIds: ['job'] });
    expect(f.options.load()).toMatchObject([{ notificationStatus: 'pending' }, { notificationStatus: 'queued' }]);
    tasks.playback({ type: 'playback.cancelled', taskIds: ['second'], reason: 'disconnected' });
    tasks.suspend(); // The socket closed before the first announcement's final receipt.
    tasks.resume();
    tasks.playback({ type: 'playback.requested', taskIds: ['second'] });
    tasks.playback({ type: 'playback.ended', taskIds: ['second'] });
    expect(f.speak.mock.calls.map(([text]) => text)).toEqual(['说到一半', '还未发送', '还未发送']);
    expect(f.options.load()).toMatchObject([{ notificationStatus: 'interrupted' }, { notificationStatus: 'delivered' }]);
  } finally {
    tasks.dispose();
  }
});

it('releases the SSE reader after a confirmed stop so the next work can start', async () => {
  let active = false,
    posted = 0;
  const cancel = vi.fn();
  const f = fixture(async (path, init) => {
    if (path === '/api/stop') {
      active = false;
      return idle();
    }
    if (init.method !== 'POST')
      return active ? Response.json({ stream_id: 'first', scene_id: 'room' }) : idle();
    if (posted++) return sse(content('第二项结果'), frame('message_stop', {}));
    active = true;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(frame('meta', { stream_id: 'first', scene_id: 'room' })),
          );
        },
        cancel,
      }),
      { headers: { 'Content-Type': 'text/event-stream' } },
    );
  });
  const tasks = new VoiceTasks(f.options);
  try {
    const first = (await tasks.run(tool('spawn_thinking', { objective: '第一项' }))) as { task_id: string };
    await tasks.run(tool('spawn_thinking', { objective: '第二项' }));
    await vi.waitFor(() =>
      expect(f.options.load()).toMatchObject([{ streamId: 'first' }, { status: 'queued' }]),
    );
    expect(await tasks.run(tool('cancel_agent_task', { task_id: first.task_id }))).toMatchObject({
      status: 'cancelled',
    });
    await vi.waitFor(() =>
      expect(f.options.load()).toMatchObject([
        { status: 'cancelled' },
        { status: 'completed', result: '第二项结果' },
      ]),
    );
    expect(cancel).toHaveBeenCalledTimes(1);
  } finally {
    tasks.dispose();
  }
});

it('persists child receipts and waits for a positively attributed terminal result after restart', async () => {
  const f = fixture(async (_path, init) => (init.method === 'POST' ? sse(...childSpawn) : idle()));
  let tasks = new VoiceTasks({ ...f.options, callbackHost: true });
  try {
    tasks.resume();
    const call = tool('spawn_thinking', { objective: '整理资料' });
    const result = (await tasks.run(call)) as {
      task_id: string;
    };
    await vi.waitFor(() =>
      expect(f.options.load()).toMatchObject([
        { status: 'delegated', being: { subagents: { sub_child: 'running' } } },
      ]),
    );
    expect(f.speak).not.toHaveBeenCalled();
    const submitted = f.post.mock.calls.find(([, init]) => init.method === 'POST')!;
    expect(JSON.parse(String(submitted[1].body)).message).toContain(
      '<!-- gateway-task: ' + result.task_id + ' -->',
    );
    tasks.dispose();
    tasks = new VoiceTasks({ ...f.options, callbackHost: true });
    tasks.resume();
    expect(tasks.childResult('another', ['sub_child'], 'cb', '错误场景', { sub_child: 'done' })).toBe(false);
    expect(tasks.childResult('', [result.task_id], 'cb', '还未核实', {})).toBe(false);
    expect(tasks.childResult('', [result.task_id], 'cb', '整理完成。', { sub_child: 'done' })).toBe(true);
    expect(tasks.childResult('', [result.task_id], 'cb', '整理完成。', { sub_child: 'done' })).toBe(true);
    expect(f.speak).toHaveBeenCalledExactlyOnceWith('整理完成。', [result.task_id], undefined, { turnId: call.turnId });
    expect(f.post.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1);
    tasks.playback({ type: 'playback.requested', taskIds: [result.task_id] });
    expect(f.options.load()).toMatchObject([{ notificationStatus: 'pending' }]);
    tasks.playback({ type: 'playback.ended', taskIds: [result.task_id] });
    expect(f.options.load()).toMatchObject([{ notificationStatus: 'delivered' }]);
  } finally {
    tasks.dispose();
  }
});

it('finds a completed mobile callback from a verified child receipt when no desktop callback host exists', async () => {
  vi.useFakeTimers();
  const f = fixture(
    async () =>
      Response.json({
        origin: 'callback',
        stream_id: 'report',
        finished: true,
        events: [
          { seq: 1, event: 'content_block_delta', data: { delta: { text: '已办好。' } } },
          { seq: 2, event: 'tool_use', data: { id: 'status', name: 'portal_subagent_status' } },
          {
            seq: 3,
            event: 'tool_result',
            data: { id: 'status', result: { task_id: 'sub_child', status: 'done' } },
          },
          { seq: 4, event: 'message_stop', data: {} },
        ],
      }),
    [
      record('delegated', {
        being: { subagents: { sub_child: 'running' } },
        submitted: true,
        parentFinished: true,
      }),
    ],
  );
  const tasks = new VoiceTasks(f.options);
  try {
    tasks.resume();
    await vi.advanceTimersByTimeAsync(1510);
    expect(f.speak).toHaveBeenCalledExactlyOnceWith('已办好。', ['job']);
    await vi.advanceTimersByTimeAsync(8000);
    expect(f.post).toHaveBeenCalledTimes(1);
  } finally {
    tasks.dispose();
  }
});

it('uses only the confirmed standalone query when the tool switches the subject', async () => {
  const f = fixture(async (_route,init) => init.method === 'POST' ?
    sse(content('今天晴。'),frame('message_stop',{})) : idle());
  const tasks = new VoiceTasks({ ...f.options, callbackHost:true });
  try {
    await tasks.run({ ...tool('spawn_thinking',{objective:'帮我查私信'}), transcript:'帮我查一下天气' });
    await vi.waitFor(() => expect(f.options.load()).toMatchObject([{status:'completed'}]));
    const body = JSON.parse(String(f.post.mock.calls[1][1].body));
    expect(body.message).toMatch(/^帮我查一下天气/);
    expect(body.message).not.toContain('查私信');
  } finally { tasks.dispose(); }
});

it('keeps status questions and vague edits from writing anything even with a proposed concrete tool', async () => {
  const f = fixture(async () => idle(), [record('scheduled')]);
  const tasks = new VoiceTasks({ ...f.options, callbackHost: true });
  try {
    const scope = tasks.cancellableIds();
    for (const name of ['spawn_thinking','update_agent_task','cancel_agent_task','update_being_memory']) {
      const call = tool(name, { task_id: 'job', objective: '周六发通知' }, scope);
      expect(await tasks.run({ ...call, transcript: '刚才那个怎么样了？' }))
        .toMatchObject({ status: 'error', message: expect.stringContaining('进度') });
      expect(await tasks.run({ ...call, transcript: '那你再帮我改一下' }))
        .toMatchObject({ status: 'error', message: expect.stringContaining('怎么改') });
    }
    expect(await tasks.run({ ...tool('update_agent_task', { task_id: 'job', objective: '换到周六' }, scope),
      transcript: '改到周三' })).toMatchObject({ status: 'error', message: expect.stringContaining('提醒') });
    expect(f.options.load()).toMatchObject([{ status: 'scheduled', objective: '做事' }]);
    expect(f.post).not.toHaveBeenCalled();
  } finally { tasks.dispose(); }
});

it('keeps a short correction on the queued original and uses the confirmed value exactly once', async () => {
  vi.useFakeTimers();
  let busy = true;
  const f = fixture(async (_route, init) => init.method === 'POST' ? sse(content('已改。'), frame('message_stop', {}))
    : busy ? Response.json({ finished:false }) : idle());
  const tasks = new VoiceTasks({ ...f.options, callbackHost:true });
  try {
    const { task_id } = await tasks.run(tool('spawn_thinking',{ objective:'帮我约周二开会' })) as {task_id:string};
    const scope = tasks.cancellableIds();
    const edit = { ...tool('update_agent_task', { task_id, objective:'改成周五' }, scope), transcript: '改成周三' };
    expect(await tasks.run({ ...edit, name:'spawn_thinking' })).toMatchObject({status:'error'});
    await Promise.all([tasks.run(edit), tasks.run({ ...edit, id:'other' })]);
    busy = false;
    await vi.advanceTimersByTimeAsync(2_000);
    const posts = f.post.mock.calls.filter(([, init])=>init.method==='POST');
    expect(posts).toHaveLength(1);
    const body = JSON.parse(String(posts[0][1].body));
    expect(body.message).toContain('帮我约周二开会');
    expect(body.message.match(/改成周三/g)).toHaveLength(1);
    expect(body.message).not.toContain('周五');
    expect(tasks.taskContext()).toMatchObject([
      { id:task_id, status:'completed', objective:'帮我约周二开会', latest_input:'改成周三' },
    ]);
  } finally { tasks.dispose(); }
});

it('asks which task rather than trusting a guessed selector when the correction has two possible targets', async () => {
  const f = fixture(async () => idle(), [record('delegated')]);
  const updateText = vi.fn();
  const tasks = new VoiceTasks({ ...f.options, callbackHost: true, updateText,
    textWork: () => ({ scene_id:'room', stream_id:'text', status:'running', order:3 }) });
  try {
    const edit = { ...tool('update_agent_task', { task_id:'text', objective:'改成周三' }, tasks.cancellableIds()),
      transcript:'改成周三' };
    expect(await tasks.run(edit)).toMatchObject({ status:'error', message:expect.stringContaining('哪一件') });
    expect(updateText).not.toHaveBeenCalled();
    expect(f.post).not.toHaveBeenCalled();
  } finally { tasks.dispose(); }
});

it.each(['update_agent_task','cancel_agent_task'])('only forwards one %s per turn when a provider changes call IDs', async name => {
  const f = fixture(async () => idle());
  const updateText = vi.fn(async () => new Response(null, { status:202 }));
  const stopText = vi.fn(async () => idle());
  const tasks = new VoiceTasks({ ...f.options, callbackHost:true, updateText, stopText,
    textWork: () => ({ scene_id:'room', stream_id:'text', status:'running', order:4 }) });
  try {
    const call = { ...tool(name,{task_id:'text',objective:'改成周三'},tasks.cancellableIds()),
      transcript: name === 'update_agent_task' ? '改成周三' : '取消这件事' };
    const [first, second] = await Promise.all([tasks.run(call), tasks.run({...call,id:'retry'})]);
    expect(first).toMatchObject({status:name === 'update_agent_task' ? 'accepted' : 'cancelled'});
    expect(second).toEqual(first);
    expect(await tasks.run({...call, id:'late'})).toEqual(first);
    expect(updateText.mock.calls.length+stopText.mock.calls.length).toBe(1);
  } finally { tasks.dispose(); }
});

it('does not splice a follow-up when the original finishes during the availability check', async () => {
  vi.useFakeTimers();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let release!: (response: Response) => void;
  const lookup = new Promise<Response>(resolve => { release = resolve; });
  let busy = false;
  const f = fixture(async (_route, init) => {
    if (init.method !== 'POST') return busy ? lookup : idle();
    busy = true;
    return new Response(new ReadableStream<Uint8Array>({ start(stream) {
      controller = stream;
      stream.enqueue(new TextEncoder().encode(frame('meta',{stream_id:'one',scene_id:'room'})));
    } }), { headers:{'Content-Type':'text/event-stream'} });
  });
  const tasks = new VoiceTasks({ ...f.options, callbackHost:true });
  try {
    await tasks.run(tool('spawn_thinking',{objective:'整理需求'}));
    await vi.advanceTimersByTimeAsync(100);
    const edit = tasks.run({ ...tool('update_agent_task',{objective:'改成周三'},tasks.cancellableIds()),
      transcript:'改成周三' });
    controller.enqueue(new TextEncoder().encode(content('这是原结果。')+frame('message_stop',{})));
    controller.close();
    await vi.advanceTimersByTimeAsync(100);
    release(Response.json({stream_id:'one',scene_id:'room',finished:false}));
    expect(await edit).toMatchObject({status:'error'});
    expect(f.options.load()).toMatchObject([{status:'completed',result:'这是原结果。',objective:'整理需求'}]);
    expect(f.post.mock.calls.filter(([,init])=>init.method==='POST')).toHaveLength(1);
  } finally { tasks.dispose(); }
});

it('corrects the only typed request captured at speech onset and accepts only a 202 splice receipt', async () => {
  const f = fixture(async () => idle());
  const text = { scene_id: 'room', stream_id: 'text', status: 'running', order: 3, objective: '列出清单' };
  const updateText = vi.fn(async () => new Response(null, { status: 202 }));
  const tasks = new VoiceTasks({ ...f.options, textWork: () => text, updateText });
  try {
    const scope = tasks.cancellableIds();
    const correct = () => tasks.run(tool('update_agent_task', { objective: '只列三项' }, scope));
    expect(await correct()).toEqual({ status: 'accepted', task_id: 'text' });
    expect(updateText).toHaveBeenCalledExactlyOnceWith('text', 3, '只列三项');
    updateText.mockResolvedValueOnce(new Response('新流不算修正成功', { status: 200 }));
    expect(await correct()).toMatchObject({ status: 'error' });
    text.order++;
    expect(await correct()).toMatchObject({ status: 'error' });
    expect(await tasks.run(tool('update_agent_task', { task_id: 'text', objective: '改到周四' }, scope)))
      .toMatchObject({ status: 'error' });
    text.scene_id = 'other';
    expect(await tasks.run(tool('update_agent_task', { objective: '改到周四' }, tasks.cancellableIds())))
      .toMatchObject({ status: 'error' });
    expect(updateText).toHaveBeenCalledTimes(2);
    expect(f.post).not.toHaveBeenCalled();
    expect(f.options.load()).toEqual([]);
  } finally { tasks.dispose(); }
});

it('reports, corrects and cancels typed work by the same ID while another voice task is active', async () => {
  const f = fixture(async () => idle(), [record('scheduled')]);
  const text = { scene_id: 'room', stream_id: 'text', status: 'running', order: 4, objective: '列出清单' };
  const updateText = vi.fn(async () => new Response(null, { status: 202 }));
  const stopText = vi.fn(async () => idle());
  const tasks = new VoiceTasks({ ...f.options, textWork: () => text, updateText, stopText });
  try {
    const scope = tasks.cancellableIds();
    expect(await tasks.run(tool('get_agent_task_status', { list_all: true })))
      .toMatchObject({ active_count: 2, textWork: text, tasks: [{ id: 'job' }] });
    expect(await tasks.run(tool('get_agent_task_status', { task_id: 'text' })))
      .toMatchObject({ active_count: 1, textWork: text, tasks: [] });
    expect(await tasks.run(tool('get_agent_task_status', { task_id: 'job' })))
      .toMatchObject({ active_count: 1, textWork: undefined, tasks: [{ id: 'job' }] });
    const correct = (args: object) => tasks.run(tool('update_agent_task', { objective: '只列三项', ...args }, scope));
    expect(await correct({})).toMatchObject({ status: 'error' });
    expect(await correct({ task_id: 'other' })).toMatchObject({ status: 'error' });
    expect(await correct({ task_id: 'text', stream_id: 'job' })).toMatchObject({ status: 'error' });
    expect(await correct({ task_id: 'text' })).toEqual({ status: 'accepted', task_id: 'text' });
    expect(updateText).toHaveBeenCalledExactlyOnceWith('text', 4, '只列三项');
    expect(await tasks.run(tool('cancel_agent_task', { task_id: 'text' }, scope))).toMatchObject({ status: 'cancelled' });
    expect(stopText).toHaveBeenCalledExactlyOnceWith('text', 4);
    expect(f.options.load()).toMatchObject([{ id: 'job', objective: '做事', status: 'scheduled' }]);
    expect(f.post).not.toHaveBeenCalled();
  } finally { tasks.dispose(); }
});

it('requires actual child stop receipts and never stops another scene or a newly spliced text message', async () => {
  let confirmed = false,
    order = 1;
  const stopText = vi.fn(async () => idle());
  const f = fixture(
    async (_path, init) => {
      expect(init.method).toBe('POST');
      return confirmed
        ? sse(
            frame('tool_use', { id: 'cancel', name: 'portal_subagent_control' }),
            frame('tool_result', { id: 'cancel', result: { task_id: 'sub_child', status: 'cancelled' } }),
          )
        : sse(content('已经取消'));
    },
    [
      record('delegated', {
        being: { subagents: { sub_child: 'running' } },
        submitted: true,
        parentFinished: true,
      }),
      record('delegated', { id: 'foreign', scene: { scene_id: 'elsewhere' } }),
    ],
  );
  const tasks = new VoiceTasks({
    ...f.options,
    callbackHost: true,
    textWork: () => ({ scene_id: 'room', stream_id: 'text', status: 'running', order }),
    stopText,
  });
  try {
    const scope = tasks.cancellableIds();
    expect(await tasks.run(tool('cancel_agent_task', {}, scope))).toMatchObject({ status: 'error' });
    expect(await tasks.run(tool('cancel_agent_task', { task_id: 'foreign' }, scope))).toMatchObject({
      status: 'error',
    });
    expect(f.post).not.toHaveBeenCalled();
    expect(await tasks.run(tool('cancel_agent_task', { task_id: 'job' }, scope))).toMatchObject({
      status: 'error',
    });
    expect(tasks.childStates()).toEqual({ sub_child: 'running' });
    confirmed = true;
    expect(await tasks.run(tool('cancel_agent_task', { task_id: 'job' }, scope))).toMatchObject({
      status: 'cancelled',
    });
    expect(tasks.childResult('', ['sub_child'], 'late', '迟到的结果', { sub_child: 'done' })).toBe(true);
    expect(f.speak).not.toHaveBeenCalled();
    order++;
    expect(await tasks.run(tool('cancel_agent_task', { stream_id: 'text' }, scope))).toMatchObject({
      status: 'error',
    });
    expect(stopText).not.toHaveBeenCalled();
    expect(
      await tasks.run(tool('cancel_agent_task', { stream_id: 'text' }, tasks.cancellableIds())),
    ).toMatchObject({ status: 'cancelled' });
    expect(stopText).toHaveBeenCalledExactlyOnceWith('text', 2);
  } finally {
    tasks.dispose();
  }
});

it('recovers the original stream with contiguous replay, skips unrelated scene continuations, and never repeats the POST', async () => {
  let reads = 0;
  const f = fixture(async () => {
    if (!reads++) throw new TypeError('network unavailable');
    return Response.json({
      stream_id: 'existing',
      finished: true,
      events: [
        { seq: 1, event: 'meta', data: { scene_id: 'elsewhere' } },
        { seq: 2, event: 'content_block_delta', data: { delta: { text: '其他场景' } } },
        { seq: 3, event: 'meta', data: { scene_id: 'room' } },
        { seq: 4, event: 'content_block_delta', data: { delta: { text: '恢复结果' } } },
        { seq: 5, event: 'message_stop', data: {} },
      ],
    });
  }, [record('running', { streamId: 'existing', submitted: true, result: '半截' })]);
  const tasks = new VoiceTasks(f.options);
  try {
    tasks.resume();
    await vi.waitFor(
      () => expect(f.options.load()).toMatchObject([{ status: 'completed', result: '恢复结果' }]),
      { timeout: 2500 },
    );
    expect(f.post.mock.calls.map(([url]) => url)).toEqual([
      '/api/stream/active?after=0',
      '/api/stream/active?after=0',
    ]);
    expect(f.speak).toHaveBeenCalledExactlyOnceWith('恢复结果', ['job']);
  } finally {
    tasks.dispose();
  }
});

it('does not claim completion from a missing replay frame or resend a submission with no stream receipt', async () => {
  const f = fixture(
    async () =>
      Response.json({
        stream_id: 'seen',
        finished: true,
        events: [{ seq: 4, event: 'content_block_delta', data: { delta: { text: '残缺结果' } } }],
      }),
    [
      record('running', { streamId: 'seen', submitted: true }),
      record('running', { id: 'unconfirmed', submitted: true }),
    ],
  );
  const tasks = new VoiceTasks(f.options);
  try {
    await vi.waitFor(() =>
      expect(f.options.load()).toMatchObject([{ status: 'unconfirmed' }, { status: 'unconfirmed' }]),
    );
    expect(f.post).toHaveBeenCalledTimes(1);
    expect(f.post.mock.calls[0][0]).toBe('/api/stream/active?after=0');
  } finally {
    tasks.dispose();
  }
});
