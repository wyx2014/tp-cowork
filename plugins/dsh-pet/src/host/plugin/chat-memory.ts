/**
 * 对话与记忆：读写记忆文件、串行化对话队列、维护活跃宠物并生成碎碎念与回复。
 *
 * 不拼人设（人设归配置），不发网络请求（归 ./chat、./whisper）。
 * 依赖由 apply 显式传入（见输入类型），模块内不读全局、不建单例。
 * @module dsh-pet/src/host/plugin/chat-memory
 */
import { join } from 'node:path';
import { generateChat, type ChatMemoryMessage } from '../chat.ts';
import { chatActionNames } from '../chat-action.ts';
import { peekCachedEnvironment, type EnvironmentFacts } from '../environment.ts';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { composeSystemPrompt, petPersona } from '../persona.ts';
import { findPetInstance, readAllConfig, removeRoundsByTs, sliceMemoryRounds } from '../config.ts';
import type { PetImageRef } from '../image-attachment.ts';
import { limitPool, matchMeme, pickMeme, readMemePool } from '../memes.ts';
import { createPetAgentRunner, type PetChatStreamCallbacks } from '../pet-agent.ts';
import { generateWhisper } from '../whisper.ts';
import { createMemoryOrphans } from './memory-orphans.ts';
import { configuredModel } from '../model-selection.ts';
import { SLEEP_TALK_INSTRUCTION } from '../whisper.ts';
import { pickVoiceSurface, type VoiceTarget } from '../surface.ts';
import type { HostSetup } from './setup.ts';
import type { HostContext } from './context.ts';
import {
  activeChatMemoryProvider,
  type ChatContent,
  type ChatContentPatch,
  type ChatTurn,
} from '../chat-memory-provider.ts';

/** 第三方召回的硬超时（ms）：到点按“不修改内容”继续生成，不拖住这一轮对话。 */
const RECALL_TIMEOUT_MS = 1500;

/** 悬浮气泡首帧流式推送延迟（ms）：快路径（如本地直拨或单包短回复）直接落终态，不产生冗余中间帧。 */
const BUBBLE_STREAM_START_DELAY_MS = 120;

/** 悬浮气泡流式节流间隔（ms）：控制 /state 长轮询刷新频率，兼顾流畅度与渲染开销。 */
const BUBBLE_STREAM_THROTTLE_MS = 180;

/** 流式气泡临时驻留时长（ms）：确保生成较慢时气泡不会中途自动收起。 */
const BUBBLE_STREAM_DURATION_MS = 30_000;

/** 校验召回补丁里的历史项：形状不对的整段丢弃，避免坏数据把生成打崩。 */
function isChatTurn(value: unknown): value is ChatTurn {
  const turn = value as { role?: unknown; content?: unknown; ts?: unknown } | null;
  return (
    (turn?.role === 'user' || turn?.role === 'assistant') &&
    typeof turn?.content === 'string' &&
    typeof turn?.ts === 'number'
  );
}

/** 这一句该由哪一端念：取宠物实例的 display 推导（桌面优先）；两端都不显示时为 `undefined`。 */
function voiceTargetFor(pet: Record<string, unknown>): VoiceTarget | undefined {
  return pickVoiceSurface(String(pet.display ?? '')) ?? undefined;
}

/** 对话单轮附加选项：流式回调与取消信号。 */
export interface ChatWithPetOptions {
  readonly callbacks?: PetChatStreamCallbacks;
  readonly signal?: AbortSignal;
}

/** 对话与记忆的输入：装配期对象与更早的工厂。 */
export type ChatMemoryInput = {
  /** 宿主上下文（apply 收到的那一个）。 */
  ctx: HostContext;
  /** 可选服务查询口（测试桩省略时默认返回 undefined，自动降级裸调）。 */
  optionalService?: (name: string) => unknown;
} & Pick<HostSetup, 'configPaths'> &
  Pick<HostSetup, 'log'> &
  Pick<HostSetup, 'memeDirsFor'> &
  Pick<HostSetup, 'playback'> &
  Pick<HostSetup, 'state'> &
  Pick<HostSetup, 'userRoot'>;

/**
 * 创建对话与记忆。
 */
export function createChatMemory(deps: ChatMemoryInput) {
  const { ctx, configPaths, log, memeDirsFor, playback, state, userRoot } = deps;
  const optionalService =
    deps.optionalService ??
    ((serviceName: string): unknown => {
      const get = (ctx as { get?: (n: string, required?: boolean) => unknown } | null)?.get;
      if (typeof get === 'function') return get.call(ctx, serviceName, false);
      return (ctx as Record<string, unknown> | null)?.[serviceName];
    });
  const petAgents = createPetAgentRunner({ ctx, optionalService, userRoot, log });
  // 命令「当前桌宠」（/pet 选择、/chat 使用）：全局单值不分会话；进程内内存，重启回默认第一只
  let activePetId = '';

  // 碎碎念周期调度的「上次生成时刻」（按宠物）：调度拍据此判断到没到点。
  // 生成结果直接写 S，多端共享同一句由 S 天然保证，不需要第二份缓存。
  const lastWhisperAt = new Map<string, number>();

  // 对话记忆文件（唯一读写方 = 本进程；浏览器/桌面两端都只是客户端 → 同一实例天然共享同一份记忆）。
  // 结构双层：{ <种类桶 assetRoot ?? petId>: { <实例 id>: { messages: ChatMemoryMessage[] } } }
  const memoryPath = join(userRoot, 'memory.json');

  // 磁盘记忆文件短锁：只在毫秒级 memory.json 读改写期间持有，绝不包裹耗时 LLM / Agent 执行。
  let memoryFileQueue: Promise<void> = Promise.resolve();

  // 按宠物分桶的对话串行队列：同一只宠物的对话与删历史有序排队，但不同宠物之间互不阻塞。
  const petChatQueues = new Map<string, Promise<void>>();

  /** 读记忆文件：不存在 → 空；解析失败/根不是对象 → 记日志 + 空记忆（不备份、不改写源文件） */
  const readMemory = async (): Promise<Record<string, Record<string, { messages: ChatMemoryMessage[] }>>> => {
    let raw: string;
    try {
      raw = await readFile(memoryPath, 'utf8');
    } catch {
      return {}; // 文件不存在 = 尚无记忆
    }
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      return parsed as Record<string, Record<string, { messages: ChatMemoryMessage[] }>>;
    } catch (e) {
      log.error(
        `dsh-pet: 记忆文件无法解析（对话将从头开始）：${memoryPath}（${e instanceof Error ? e.message : String(e)}）`,
      );
      return {};
    }
  };

  const writeMemory = async (mem: Record<string, Record<string, { messages: ChatMemoryMessage[] }>>): Promise<void> => {
    await mkdir(userRoot, { recursive: true });
    await writeFile(memoryPath, JSON.stringify(mem, null, 2), 'utf8');
  };

  /** 只保护 memory.json 磁盘读改写的短锁（不包裹 LLM / Agent 生成期）。 */
  const withMemoryFileLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = memoryFileQueue.then(fn, fn);
    memoryFileQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  /** 按 petId 串行化同一只宠物的对话与删历史，避免跨宠物互相阻塞。 */
  const withPetChatLock = <T>(petId: string, fn: () => Promise<T>): Promise<T> => {
    const tail = petChatQueues.get(petId) ?? Promise.resolve();
    const run = tail.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    petChatQueues.set(petId, settled);
    void settled.finally(() => {
      if (petChatQueues.get(petId) === settled) petChatQueues.delete(petId);
    });
    return run;
  };

  /** 某宠物的最终人设 system：实例级 `pets[].whisperPrompt` 优先，没写回落到所属条目的那份。
   *  拼装在 ./persona（纯函数）：人设正文 + 名字声明 + 一行时间背景，时间每次现算；
   *  对话路径传 `{ historyTimes: true }` 追加【历史】说明，碎碎念没有历史，不传。
   *  `env` 是城市与天气：对话、碎碎念、梦话都传——它们说的是同一只宠物此刻的处境。
   *  收 `findPetInstance` 的命中结果而不是 (petId, cfg)：调用方都已解析过，再查只会多一处
   *  「查不到就兜底 main」的不可达分支。 */
  const petSystemPrompt = (
    found: { conf: Record<string, unknown>; pet: Record<string, unknown> },
    options: { historyTimes?: boolean; env?: EnvironmentFacts } = {},
  ): string =>
    composeSystemPrompt({
      prompt: petPersona(found.conf, found.pet),
      name: String(found.pet.name ?? ''),
      id: String(found.pet.id ?? ''),
      now: new Date(),
      ...(options.historyTimes === true ? { historyTimes: true } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
    });

  /** 对话记忆轮数（1 轮 = 1 问 1 答）：该宠物所属条目的 chatMemoryRounds（合并器已填默认）。
   *  收已解析的条目配置：调用方都已拿到 `findPetInstance` 的结果。 */
  const memoryRounds = (conf: Record<string, unknown>): number => {
    const v = Number(conf.chatMemoryRounds);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 5;
  };

  /**
   * 对话前修改内容：召回钩子返回要覆盖的字段，核心合并后再交给模型。
   *
   * 超时、抛错、返回非法形状都当“不修改”，只记提供者 id 与原因。
   *
   * @param petId - 目标宠物；第三方按它区分记忆空间。
   * @param content - 本轮将要发给模型的 system/history/userText。
   * @returns 合法的覆盖字段；没有可应用的字段时 undefined。
   */
  const recallPatch = async (petId: string, content: ChatContent): Promise<ChatContentPatch | undefined> => {
    const provider = activeChatMemoryProvider();
    const recall = provider?.recall;
    if (!provider || !recall) return undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), RECALL_TIMEOUT_MS);
        timer.unref?.();
      });
      const result = await Promise.race([Promise.resolve(recall.call(provider, { petId, ...content })), timeout]);
      if (!result || typeof result !== 'object') return undefined;
      const patch: { system?: string; history?: readonly ChatTurn[]; userText?: string } = {};
      if (typeof result.system === 'string') patch.system = result.system;
      if (typeof result.userText === 'string') patch.userText = result.userText;
      if (Array.isArray(result.history) && result.history.every(isChatTurn)) patch.history = result.history;
      return Object.keys(patch).length === 0 ? undefined : patch;
    } catch (error) {
      log.warn(
        '[dsh-pet] 记忆召回失败 id=' + provider.id + '：' + (error instanceof Error ? error.message : String(error)),
      );
      return undefined;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  /**
   * 落盘后接收这一轮问答：核心不等待，失败只记提供者 id 与原因。
   *
   * @param petId - 目标宠物。
   * @param turn - 本轮问答与元信息；action/image 只是名字，不含素材本体。
   */
  const captureTurn = (
    petId: string,
    turn: { userText: string; replyText: string; action?: string; image?: string; ts: number },
  ): void => {
    const provider = activeChatMemoryProvider();
    const capture = provider?.capture;
    if (!provider || !capture) return;
    void Promise.resolve()
      .then(() => capture.call(provider, { petId, ...turn }))
      .catch((error) => {
        log.warn(
          '[dsh-pet] 记忆接收失败 id=' + provider.id + '：' + (error instanceof Error ? error.message : String(error)),
        );
      });
  };

  /** 生成并返回某宠物的一句碎碎念（周期调度、菜单手动触发与命令行共用）：人设取它自己的 whisperPrompt，
   *  没写回落到所属条目；成功写进 S 的 pets.<id>.say——碎碎念 / 命令气泡 / 对话回复在前端是同一条
   *  展示链路，所以共用一个叶子。配图开关开启时从表情包池随机抽 1 张。
   *  失败带回真实 reason（含 unknown-pet / unknown-image），成功带回生成的文本——调用方不必再拉一拍 /state。
   *
   *  @param petId - 目标宠物实例 id。
   *  @param image - 指定配图的名称：给了就只用这张（不受 whisperImageEnabled 门控，手动点图是显式意图），
   *  不在池内返回 unknown-image；缺省 = 按开关随机抽或纯文本。
   *  @param voiceTo - 这一句该由哪一端念；缺省按它自己的 display 推导（桌面优先，见 {@link pickVoiceSurface}）。
   *  路由层带 `?surface=` 的会显式传请求面，其余调用点留空即可。
   *  @param kind - 这次生成的来源：`whisper` = 周期调度，受 `voiceWhisperEnabled` 管；`manual` = 菜单、
   *  斜杠命令、路由主动触发，不看那个开关（用户主动点的就是这一句）。缺省 `manual`。
   */
  const publishWhisper = async (
    petId: string,
    image?: string,
    voiceTo?: VoiceTarget,
    kind: 'whisper' | 'manual' = 'manual',
  ): Promise<
    | { ok: true; text: string; image?: string }
    | { ok: false; reason: 'provider-missing' | 'generate-error' | 'unknown-pet' | 'unknown-image'; message?: string }
  > => {
    const cfg = readAllConfig(configPaths);
    const found = findPetInstance(cfg, petId);
    // 宠物可能在「校验那次读」与这里之间被删（配置随时会变，两次读之间就是窗口）：
    // 明确失败、不生成不写 S——写下去就是一只已不存在宠物的幽灵叶子（常驻到进程重启）。
    if (!found) return { ok: false, reason: 'unknown-pet', message: '没有这只桌宠：' + petId };
    // 每一类语音由自己的开关决定：周期调度看 voiceWhisperEnabled，手动触发（右键菜单、
    // 斜杠命令）看 voiceEnabled。叶子不带 voiceTo = 谁都不念，气泡照旧弹。
    const whisperVoiceOn = cfg.main?.voiceWhisperEnabled === true;
    const manualVoiceOn = cfg.main?.voiceEnabled === true;
    const voiceOff = kind === 'whisper' ? !whisperVoiceOn : !manualVoiceOn;
    const target = voiceOff ? undefined : (voiceTo ?? voiceTargetFor(found.pet));
    const system = petSystemPrompt(found, { env: peekCachedEnvironment() });
    // 池只算一次：点名的图与随机抽图共用同一份（含文件存在性判定）。
    const pool = readMemePool(found.conf.memes, memeDirsFor(found.entry));
    // 点名了却没命中 = 配置写错或图已被删：明确失败，不静默换成另一张（点了 A 却看到 B 会以为坏了）。
    const forced = image === undefined ? undefined : matchMeme(pool, image);
    if (image !== undefined && forced === undefined) {
      return { ok: false, reason: 'unknown-image', message: '表情包不在池内：' + image };
    }
    const meme = forced ?? (found.conf.whisperImageEnabled === true ? pickMeme(pool) : undefined);
    // 模型：条目配置的 whisperModel 优先（留空 = 不指定）；生成侧失败会回落到当前对话的模型重试一次
    const result = await generateWhisper(ctx, {
      system,
      meme,
      preferred: configuredModel(found.conf, 'whisperModel'),
    });
    if (!result.ok) {
      // 失败不写 S：静默跳过 + warn，不伪造文案、不弹错误气泡
      log.warn(
        '[dsh-pet] 碎碎念生成失败 pet=' +
          petId +
          ' reason=' +
          result.reason +
          (result.message ? ' ' + result.message : ''),
      );
      // 真实 reason 原样带回：路由若把失败硬编码成 generate-error，独立模式下已算出的
      // provider-missing 就会在边界被吞掉（API.md 描述的降级 reason 正是它）。
      return result;
    }
    state.writePet(petId, 'say', {
      text: result.text,
      ...(result.image ? { image: result.image } : {}),
      ...(target ? { voiceTo: target } : {}),
    });
    // 成功也留一行：否则 logs.txt 里「没触发」与「触发了并且成功」无法区分。
    log.info(
      `[dsh-pet] 碎碎念生成成功 pet=${petId}，${result.text.length} 字` +
        (result.image ? `，配图=${result.image}` : ''),
    );
    // 文本随返回值带出，且与刚写进叶子的是同一个变量：两条出口给同一份文本，不是一个真相两个版本
    return { ok: true, text: result.text, ...(result.image ? { image: result.image } : {}) };
  };

  /** 生成并写一句梦话：system 只用人设，功能指令在 whisper（与碎碎念同属代码常量）；不配图、不念、不换动画。
   *  睡着时「换动画」本身就是打扰，所以写 `say` 显式 `anim: false`，也不写 `voiceTo`。
   *  @returns 是否真的生成并写进了 S；失败只留一行日志，调度下一拍再试。 */
  const publishSleepTalk = async (petId: string): Promise<boolean> => {
    const cfg = readAllConfig(configPaths);
    const found = findPetInstance(cfg, petId);
    if (!found) return false;
    const system = petSystemPrompt(found, { env: peekCachedEnvironment() });
    const result = await generateWhisper(ctx, {
      system,
      preferred: configuredModel(found.conf, 'whisperModel'),
      instruction: SLEEP_TALK_INSTRUCTION,
    });
    if (!result.ok) {
      log.warn(
        '[dsh-pet] 梦话生成失败 pet=' +
          petId +
          ' reason=' +
          result.reason +
          (result.message ? ' ' + result.message : ''),
      );
      return false;
    }
    state.writePet(petId, 'say', { text: result.text, anim: false });
    log.info(`[dsh-pet] 梦话生成成功 pet=${petId}，${result.text.length} 字`);
    return true;
  };

  /** 与某只宠物对话：截取最近记忆 → 通过 DSH Agent（或裸 LLM 降级）流式生成回复 → 短锁写盘 → 写进 S 的 pets.<id>.say。
   *  供 POST /chat、POST /chat/stream 与 /chat 命令共用；按 petId 串行，不锁死其它宠物与孤儿管理。 */
  const chatWithPet = async (
    petId: string,
    text: string,
    image?: PetImageRef,
    options?: ChatWithPetOptions,
  ): Promise<
    | { ok: true; text: string; ts: number; image?: string; action?: string }
    | { ok: false; reason: 'provider-missing' | 'generate-error' | 'unknown-pet'; message?: string }
  > => {
    // 环境事实 0ms 同步读缓存（必要时后台静默预取），绝不阻塞对话热路径。
    const env = peekCachedEnvironment();
    return withPetChatLock(petId, async () => {
      const cfg = readAllConfig(configPaths);
      const found = findPetInstance(cfg, petId);
      // 宠物在「校验那次读」与这里之间被删了——明确失败，不在 memory.json 留下已删宠物的分桶或幽灵叶子。
      if (!found) return { ok: false, reason: 'unknown-pet', message: '没有这只桌宠：' + petId };
      const rounds = memoryRounds(found.conf);
      // 配图：开关关闭 → 空池（指令与解析都不介入）；目录链按所属条目取。
      // 张数上限（chatImageLimit，0 = 不限制）：整张清单每条消息都要附，截断后费用上限可控。
      const pool =
        found.conf.chatImageEnabled === true
          ? limitPool(readMemePool(found.conf.memes, memeDirsFor(found.entry)), Number(found.conf.chatImageLimit))
          : [];
      // 动作名单：开关开启才取（关掉 = 不注入也不解析）；名单本身为空（没配 categories）同样等于关闭。
      const actions = found.conf.chatAnimationEnabled === true ? chatActionNames(found.conf.animations) : [];

      // 只在读历史快照时短持有文件锁，生成期间释放文件锁，不阻塞其它宠物读写 memory.json。
      const list = await withMemoryFileLock(async () => {
        const mem = await readMemory();
        const existing =
          mem[found.entry] && typeof mem[found.entry] === 'object' && !Array.isArray(mem[found.entry])
            ? mem[found.entry]?.[petId]
            : undefined;
        if (existing !== undefined && (!existing || !Array.isArray(existing.messages))) {
          log.error(`[dsh-pet] 记忆结构异常（messages 不是数组）pet=${petId}，按新会话处理：${memoryPath}`);
        }
        const messages = existing && Array.isArray(existing.messages) ? existing.messages : [];
        return sliceMemoryRounds(messages, rounds);
      });

      // 人设：实例级 whisperPrompt 优先，没写回落所属条目（与碎碎念同一拼装）。
      // 有历史才追加【历史】段：没有历史时那段话在描述不存在的前缀，只会误导模型。
      const system = petSystemPrompt(found, { historyTimes: list.length > 0, env });
      // 图片只记尺寸与字节数（不记 base64）：模型不支持读图时 dsh-llm 会把它投影成占位文本，靠这行日志定位
      if (image !== undefined) {
        log.info(
          `[dsh-pet] 对话附带图片 pet=${petId}，${image.width}x${image.height}，${image.bytes} 字节` +
            '（模型不支持读图时内核会以占位文本代替）',
        );
      }
      // 第三方记忆：对话前修改内容；失败或超时降级为原内容（见 recallPatch）。
      const patch = await recallPatch(petId, {
        system,
        history: list.map(({ role, content, ts }) => ({ role, content, ts })),
        userText: text,
      });

      // 悬浮气泡节流流式预览：快路径（<120ms 直接完工）零中间写入；长流每 180ms 推一次 streaming:true 预览（不播语音、不重播动画）。
      let bubbleTimer: ReturnType<typeof setTimeout> | undefined;
      let pendingPreview = '';
      let lastPushedPreview = '';
      let lastPushAt = 0;
      const flushBubblePreview = (): void => {
        bubbleTimer = undefined;
        if (pendingPreview === '' || pendingPreview === lastPushedPreview) return;
        lastPushedPreview = pendingPreview;
        lastPushAt = Date.now();
        state.writePet(petId, 'say', {
          text: pendingPreview,
          anim: false,
          streaming: true,
          duration: BUBBLE_STREAM_DURATION_MS,
        });
      };
      const scheduleBubblePreview = (preview: string): void => {
        const clean = preview.trim();
        if (clean === '' || clean === pendingPreview) return;
        pendingPreview = clean;
        if (bubbleTimer !== undefined) return;
        const delay =
          lastPushAt === 0
            ? BUBBLE_STREAM_START_DELAY_MS
            : Math.max(0, BUBBLE_STREAM_THROTTLE_MS - (Date.now() - lastPushAt));
        bubbleTimer = setTimeout(flushBubblePreview, delay);
        bubbleTimer.unref?.();
      };
      const stopBubblePreview = (): void => {
        if (bubbleTimer !== undefined) {
          clearTimeout(bubbleTimer);
          bubbleTimer = undefined;
        }
      };

      const callbacks: PetChatStreamCallbacks = {
        onDelta: (delta, visibleText) => {
          options?.callbacks?.onDelta?.(delta, visibleText);
          scheduleBubblePreview(visibleText);
        },
        onStatus: (status) => {
          options?.callbacks?.onStatus?.(status);
          if (status.phase === 'tool' && status.text && pendingPreview === '') {
            scheduleBubblePreview(status.text);
          }
        },
      };

      const resolvedSystem = patch?.system ?? system;
      const resolvedHistory = patch?.history ?? list;
      const resolvedUserText = patch?.userText ?? text;
      const preferred = configuredModel(found.conf, 'chatModel');

      let generated: Awaited<ReturnType<typeof generateChat>>;
      try {
        const agentResult = await petAgents.runTurn({
          petId,
          system: resolvedSystem,
          history: resolvedHistory,
          userText: resolvedUserText,
          pool,
          actions,
          preferred,
          image,
          callbacks,
          signal: options?.signal,
        });
        generated =
          agentResult ??
          (await generateChat({
            ctx,
            system: resolvedSystem,
            history: resolvedHistory,
            userText: resolvedUserText,
            pool,
            actions,
            preferred,
            image,
            onDelta: callbacks.onDelta,
            signal: options?.signal,
          }));
      } finally {
        stopBubblePreview();
      }
      if (!generated.ok) return generated;
      const now = Date.now();
      // 落盘阶段重新短锁读改写 memory.json，确保与其它宠物并发写入互不覆盖。
      await withMemoryFileLock(async () => {
        const mem = await readMemory();
        const bucket =
          mem[found.entry] && typeof mem[found.entry] === 'object' && !Array.isArray(mem[found.entry])
            ? mem[found.entry]
            : (mem[found.entry] = {});
        const existing = bucket[petId];
        const entry = existing && Array.isArray(existing.messages) ? existing : (bucket[petId] = { messages: [] });
        // 用户上传的图只存不送：记忆要能还原「这一轮带过图」（聊天记录存档），但不把图本体重发给模型；
        // AI 配的图只回填名称标记（见 chat.ts 的 historyMarkersOf），同样不带图本体。
        entry.messages.push({ role: 'user', content: text, ts: now, ...(image ? { image } : {}) });
        entry.messages.push({
          role: 'assistant',
          content: generated.text,
          ts: now,
          ...(generated.image ? { meme: generated.image } : {}),
          // 动作名与配图名同类：落盘只存名字，回放历史时由 chat.ts 以 [动作:名] 回填——
          // 否则模型记不得自己演过什么，用户说「换一个」它无从判断
          ...(generated.action ? { action: generated.action } : {}),
        });
        await writeMemory(mem);
      });
      // 第三方记忆：落盘后异步接收；不等待、失败只记日志，不能影响这一轮回复。
      captureTurn(petId, {
        userText: text,
        replyText: generated.text,
        ts: now,
        ...(generated.action !== undefined ? { action: generated.action } : {}),
        ...(generated.image !== undefined ? { image: generated.image } : {}),
      });
      // 动作先写：与 POST /anim 同一条写回链路（记录 + anim 叶子），渲染端据此播放并回报执。
      if (generated.action !== undefined) {
        const record = playback.create(petId, generated.action);
        state.writePet(petId, 'anim', { name: generated.action, playbackId: record.playbackId });
      }
      // 回复写进 S（与碎碎念同一个叶子：前端本来就是同一条展示链路）。
      // 该由哪一端念按这只宠物的 display 推：对话请求带的是 surface=any，本来就没有具体的一端可用。
      // 对话回复归「手动播报」：用户发了消息才有的这一句，由 voiceEnabled 决定念不念。
      const replyVoiceTo = cfg.main?.voiceEnabled === true ? voiceTargetFor(found.pet) : undefined;
      // 只有动作没有正文（模型只写了标记）→ 不写 say，避免弹一个空气泡。
      if (generated.text !== '') {
        state.writePet(petId, 'say', {
          text: generated.text,
          ...(generated.image ? { image: generated.image } : {}),
          // 带动作时显式关掉碎碎念动画：气泡照弹，但不把刚点播的动作顶掉
          ...(generated.action !== undefined ? { anim: false } : {}),
          ...(replyVoiceTo ? { voiceTo: replyVoiceTo } : {}),
        });
      }
      // 同一份文本随返回值带出（叶子照写，不是二选一）
      return {
        ok: true as const,
        text: generated.text,
        ts: now,
        ...(generated.image ? { image: generated.image } : {}),
        ...(generated.action ? { action: generated.action } : {}),
      };
    });
  };

  /** 删除某只宠物的对话记忆：`ts` 缺省 = 清空全部，给了 ts = 只删命中的轮（一轮两条共享 ts，成对删）。
   *  按 petId 排队并同步重置该宠物的 DSH Agent 上下文，不阻塞其它宠物；磁盘读写走短文件锁。 */
  const deleteHistory = async (
    petId: string,
    ts?: readonly number[],
  ): Promise<{ ok: true; removed: number } | { ok: false; reason: 'unknown-pet'; message: string }> =>
    withPetChatLock(petId, async () => {
      const cfg = readAllConfig(configPaths);
      const found = findPetInstance(cfg, petId);
      // 与对话同一支：宠物随时可能被删，明确失败，不在文件里留没人消费的分桶
      if (!found) return { ok: false as const, reason: 'unknown-pet' as const, message: '没有这只桌宠：' + petId };
      // 同步重置该宠物的 DSH Agent 会话上下文，确保被删/清空的轮次不会残留在内存会话里。
      await petAgents.resetPet(petId);
      const removed = await withMemoryFileLock(async () => {
        const mem = await readMemory();
        const byPet = mem[found.entry];
        const before = byPet?.[petId]?.messages;
        const list = Array.isArray(before) ? before : [];
        const kept = ts === undefined ? [] : removeRoundsByTs(list, ts).messages;
        const count = list.length - kept.length;
        if (count > 0) {
          const leaf = byPet?.[petId];
          if (kept.length > 0 && leaf !== undefined) {
            leaf.messages = kept;
          } else if (byPet !== undefined) {
            // 清空（或本来就只剩坏数据）：摘掉宠物叶子；条目空了连条目一起摘
            delete byPet[petId];
            if (Object.keys(byPet).length === 0) delete mem[found.entry];
          }
          await writeMemory(mem);
        }
        return count;
      });
      // 只记数量与动作，不打正文（记忆内容是用户隐私）
      log.info(`[dsh-pet] 删除对话记忆 pet=${petId}，removed=${removed}` + (ts === undefined ? '（清空）' : ''));
      return { ok: true as const, removed };
    });

  /** 已删宠物残留历史的查询与清理（判定与读写细节见 ./memory-orphans）。 */
  const { orphanHistory, deleteOrphans } = createMemoryOrphans({
    configPaths,
    readMemory,
    writeMemory,
    withLock: withMemoryFileLock,
    log,
  });

  /** 当前活跃宠物 id（会话事件写入，余额与碎念读取）。 */
  const getActivePetId = (): string => activePetId;

  /** 改写当前活跃宠物 id。 */
  const setActivePetId = (id: string): void => {
    activePetId = id;
  };
  return {
    lastWhisperAt,
    memoryPath,
    readMemory,
    memoryRounds,
    publishWhisper,
    publishSleepTalk,
    chatWithPet,
    deleteHistory,
    orphanHistory,
    deleteOrphans,
    getActivePetId,
    setActivePetId,
    disposePetAgents: petAgents.disposeAll,
    petAgentSessionIdOf: petAgents.sessionIdOf,
  };
}
/** 对话与记忆的产出（供下游工厂按需 Pick）。 */
export type ChatMemory = ReturnType<typeof createChatMemory>;
