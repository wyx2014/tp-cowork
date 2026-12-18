/** Witty running-status phrase rotation and elapsed timer for conversation.chat.running-status. */
export const RUNNING_PHRASE_INTERVAL_MS = 7000;
export const RUNNING_CLOCK_INTERVAL_MS = 1000;

export const RUNNING_PHRASES = Object.freeze({
  zh: Object.freeze({
    playful: Object.freeze([
      '比起快，我更想给你一个不出错的答案',
      '加班的是我，下班的是你，我们各取所需',
      '正在把焦虑换算成生产力',
      '线头一点点理开',
      '灵感已抵达，正在办理入住手续',
      'TP Cowork 脑子在发热，烧的是算力',
      '别催，催熟的答案不甜',
      '一点点火候，马上出炉',
      '正在三思，刚思完第一思',
      '别担心，我办事，你放心',
      '待办在排队',
      '已经有感觉了，差一点点',
      '正在把脑子里的弹幕关掉，专心想你这条',
      '碎片们正在自动拼图，请稍候',
      '答案在嘴边，差临门一脚',
      '脑子转得冒烟了',
      '整理一下衣角',
      '别眨眼，奇迹正在加载',
      '思考使我快乐，也使我秃头',
      '目标是少让你改两轮',
      '咖啡因已就位，开始深度思考',
      '我嘞个豆，这题有点东西',
      '小齿轮努力转动中',
      '稍等，让我把脑洞补上',
      '找到线头了，顺着拉一拉',
      '正在全速奔跑，目的地就在前方',
      '正在拆解步骤，一件件帮你办妥',
      '正在翻箱倒柜找线索，马上回来',
      '刚给自己列了张清单，正在逐条打勾',
      '先在心里预演一遍，免得现场翻车',
      '细节正在对齐中，主打一个严谨',
      '把复杂问题切小块，一口一口啃完',
      '工具箱已打开，正在挑最趁手的那把',
      '正在顺着逻辑往下深挖，快摸到核心了',
      '正在给思路做体检，看看有没有漏项',
      '你先喝口水，这轮我来扛',
      '繁琐的活我来包圆，你专心拍板',
      '正在替你卷，你负责准点下班',
      '你只管出题，啃硬骨头的事交给我',
      '正在把「差不多」打磨成「刚刚好」',
      '帮你省下半小时，够你多喝一杯咖啡',
      '最关键的结论，正在帮你拎到最前面',
      '正在给结论做精装修，争取让你一稿过',
      '今日份搬砖中，保证不糊弄',
      '脏活累活交给我，好结果留给你',
      '神经元正在开碰头会，马上出纪要',
      '正在给灵感充电，马上满格',
      '刚才闪过一个好点子，正在抓回来',
      '正在把废话过滤掉，只留干货',
      '思路刚刚拐了个弯，发现一条近路',
      '正在反复验算，确保不胡说八道',
      '内存占用拉满，但运行稳得很',
      '正在打磨措辞，争取让你一眼看懂',
      '沉住气，憋个靠谱的答案给你看',
      '正在给答案抛光，马上端上桌',
    ]),
    longWait: Object.freeze([
      '我没死机，我在沉思',
      '这道题有点分量，我多琢磨两秒',
      '还在稳步推进中，放心，没有偷懒',
      '步骤稍微多一点，宁可慢半拍也不乱写',
      '正在核实关键信息，确保交到你手里的靠谱',
      '复杂任务就像慢炖汤，火候到了自然香',
      '放心切去忙别的，做好了会提醒你',
    ]),
    tips: Object.freeze([
      '每个开启的技能都会占一点上下文，精简后响应更快',
      '复杂任务，先规划再执行，比反复返工更省时间',
      '需要查外部或内部数据，先看看有没有现成的技能或 MCP',
      '结果不满意，先指出具体问题',
      '上传文件前，先告诉我你想找啥',
      '思考中，可以继续投喂新的问题',
      '想要固定格式的输出，直接给个示例模板更准',
      '经常重复做的工作，可以沉淀成专属技能反复用',
      '遇到新场景，可以先去技能商店逛逛有没有现成的',
      '需求说得越具体，一次写到位的概率越高',
      '深度投研或复杂分析，试试切到「专家团队」更省心',
      '跑完不满意不用重头来，顺着当前对话直接追问微调就行',
    ]),
  }),
  en: Object.freeze({
    playful: Object.freeze([
      'Putting the puzzle pieces together',
      'Warming up the gears',
      'Sorting out the best approach',
      'Breaking this down step by step',
      'Brewing a clean answer',
      'Polishing the details',
      'Following the thread',
      'Checking every corner',
      'Turning coffee into answers',
      'Almost got it lined up',
    ]),
    longWait: Object.freeze([
      'Still thinking, not frozen',
      'Taking a careful look before replying',
      'Complex task in progress, hang tight',
      'Feel free to multitask, I will notify you when done',
    ]),
    tips: Object.freeze([
      'Tip: Keep only needed skills enabled for faster responses',
      'Tip: You can queue follow-up questions while I am working',
      'Tip: Share an example format if you want a specific layout',
      'Tip: For deep analysis, try switching to an Expert Team',
    ]),
  }),
});

/** Normalize any active locale id (e.g. zh-CN, en-US) into 'zh' or 'en'. */
export function resolveRunningStatusLocale(localeId) {
  return /^zh/i.test(String(localeId ?? '')) ? 'zh' : 'en';
}

/**
 * Format elapsed milliseconds matching DSH's RunningStatus rules:
 * clamped to >= 1000ms, switching from seconds to minutes at 60s and hours at 3600s.
 */
export function formatRunningElapsed(ms, localeId) {
  const lang = resolveRunningStatusLocale(localeId);
  const clampedMs = Math.max(1000, Number.isFinite(ms) ? ms : 1000);
  const totalSeconds = Math.floor(clampedMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const seconds = totalSeconds % 60;
  if (lang === 'zh') {
    if (hours > 0) return `${hours}小时${minutes}分${seconds}秒`;
    if (totalSeconds >= 60) return `${minutes}分${seconds}秒`;
    return `${seconds}秒`;
  }
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (totalSeconds >= 60) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

/** Format the duration suffix appended after the running phrase, or null before startTime arrives. */
export function formatRunningDurationSuffix(startTime, now, localeId) {
  if (startTime === undefined) return null;
  const lang = resolveRunningStatusLocale(localeId);
  const duration = formatRunningElapsed(now - startTime, lang);
  return lang === 'zh' ? ` · 用时 ${duration}` : ` · ${duration}`;
}

/**
 * Fisher-Yates shuffle bag that retains state across refills and prevents the first
 * item of a new bag from repeating the last item of the previous bag.
 */
export function createShuffleBag(items, rng = Math.random) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('Running status shuffle bag requires a non-empty list');
  }
  let queue = [];
  let cursor = 0;
  let lastDrawn;
  const refill = () => {
    const copy = items.slice();
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = copy[i];
      copy[i] = copy[j];
      copy[j] = tmp;
    }
    if (copy.length > 1 && lastDrawn !== undefined && copy[0] === lastDrawn) {
      const swapIndex = 1 + Math.floor(rng() * (copy.length - 1));
      const tmp = copy[0];
      copy[0] = copy[swapIndex];
      copy[swapIndex] = tmp;
    }
    queue = copy;
    cursor = 0;
  };
  return {
    next() {
      if (cursor >= queue.length) refill();
      const item = queue[cursor];
      cursor += 1;
      lastDrawn = item;
      return item;
    },
  };
}

/** Select the phrase pool for a zero-based rotation step (playful, playful, alternating longWait/tips). */
export function selectRunningStatusPool(step, secondaryFirst) {
  if (step % 3 !== 2) return 'playful';
  const secondaryOccurrence = Math.floor(step / 3);
  const secondarySecond = secondaryFirst === 'longWait' ? 'tips' : 'longWait';
  return secondaryOccurrence % 2 === 0 ? secondaryFirst : secondarySecond;
}

/**
 * Create a layered phrase rotator with independent persistent shuffle bags across turns.
 * Step 0 and step 1 always draw from `playful`; every 3rd step alternates `longWait` and `tips`.
 */
export function createRunningStatusRotator(options = {}) {
  const rng = options.rng ?? Math.random;
  const pools = options.pools ?? RUNNING_PHRASES;
  const bags = {
    zh: {
      playful: createShuffleBag(pools.zh.playful, rng),
      longWait: createShuffleBag(pools.zh.longWait, rng),
      tips: createShuffleBag(pools.zh.tips, rng),
    },
    en: {
      playful: createShuffleBag(pools.en.playful, rng),
      longWait: createShuffleBag(pools.en.longWait, rng),
      tips: createShuffleBag(pools.en.tips, rng),
    },
  };
  let phraseSeq = 0;

  const drawForPool = (lang, pool, previousPhrase) => {
    let phrase = bags[lang][pool].next();
    if (previousPhrase !== undefined && phrase === previousPhrase && pools[lang][pool].length > 1) {
      phrase = bags[lang][pool].next();
    }
    return phrase;
  };

  const makeRound = (step, secondaryFirst, prevPhrases) => {
    const pool = selectRunningStatusPool(step, secondaryFirst);
    phraseSeq += 1;
    const phrases = {
      zh: drawForPool('zh', pool, prevPhrases?.zh),
      en: drawForPool('en', pool, prevPhrases?.en),
    };
    return { step, pool, secondaryFirst, phraseSeq, phrases };
  };

  return {
    startTurn() {
      const secondaryFirst = rng() < 0.5 ? 'longWait' : 'tips';
      return makeRound(0, secondaryFirst, undefined);
    },
    advanceTurn(current) {
      return makeRound(current.step + 1, current.secondaryFirst, current.phrases);
    },
  };
}

/**
 * Create the React component registered into `conversation.chat.running-status`.
 * Expects DSH's outer `.running`, `.runningDivider`, and `<RunningWhaleTail />` wrapper.
 */
export function createRunningStatus(React, primitives, localeSource, options = {}) {
  const h = React.createElement;
  const rotator = options.rotator ?? createRunningStatusRotator(options);
  const rotateIntervalMs = options.rotateIntervalMs ?? RUNNING_PHRASE_INTERVAL_MS;
  const clockIntervalMs = options.clockIntervalMs ?? RUNNING_CLOCK_INTERVAL_MS;
  const readActiveLocale = () => {
    const active = localeSource?.getSnapshot?.()?.active ?? localeSource?.getLocale?.()?.active;
    if (typeof active === 'string' && active) return active;
    if (typeof document !== 'undefined' && document.documentElement?.lang) return document.documentElement.lang;
    return 'zh';
  };
  const subscribeLocale = listener => (typeof localeSource?.subscribe === 'function' ? localeSource.subscribe(listener) : () => {});

  return React.memo(function TPCoworkRunningStatus({ startTime, locale: localeProp, t }) {
    const subscribedLocale = React.useSyncExternalStore(subscribeLocale, readActiveLocale, readActiveLocale);
    const lang = resolveRunningStatusLocale(localeProp ?? subscribedLocale);
    const lastDefinedStartTimeRef = React.useRef(startTime);
    const [round, setRound] = React.useState(() => rotator.startTurn());
    const [turnEpoch, setTurnEpoch] = React.useState(0);
    const [now, setNow] = React.useState(Date.now);

    React.useEffect(() => {
      if (startTime === undefined) return;
      if (lastDefinedStartTimeRef.current === undefined) {
        lastDefinedStartTimeRef.current = startTime;
        return;
      }
      if (lastDefinedStartTimeRef.current !== startTime) {
        lastDefinedStartTimeRef.current = startTime;
        setRound(rotator.startTurn());
        setTurnEpoch(epoch => epoch + 1);
      }
    }, [startTime]);

    React.useEffect(() => {
      const timer = setInterval(() => {
        setRound(prev => rotator.advanceTurn(prev));
      }, rotateIntervalMs);
      return () => { clearInterval(timer); };
    }, [turnEpoch]);

    React.useEffect(() => {
      if (startTime === undefined) return undefined;
      setNow(Date.now());
      const timer = setInterval(() => { setNow(Date.now()); }, clockIntervalMs);
      return () => { clearInterval(timer); };
    }, [startTime]);

    const phrase = round.phrases[lang];
    const phraseClassName = round.step > 0 || turnEpoch > 0
      ? 'tpcowork-running-phrase tpcowork-running-phrase--entering'
      : 'tpcowork-running-phrase';
    const durationSuffix = formatRunningDurationSuffix(startTime, now, lang);
    const translatedStatus = typeof t === 'function' ? t('runningStatusAriaLabel') : '';
    const fallbackStatus = lang === 'zh' ? 'TP Cowork 正在处理中' : 'TP Cowork is working';
    const ariaStatus = translatedStatus && translatedStatus !== 'runningStatusAriaLabel'
      ? translatedStatus
      : fallbackStatus;

    return h(React.Fragment, null,
      h('span', {
        className: 'tpcowork-running-sr-only',
        role: 'status',
        'aria-live': 'polite',
        'aria-atomic': 'true',
      }, ariaStatus),
      h(primitives.TextShimmer, {
        active: true,
        className: 'tpcowork-running-status',
        contentClassName: 'tpcowork-running-content',
      },
      h(primitives.TextShimmer, {
        key: round.phraseSeq,
        className: phraseClassName,
      }, phrase),
      durationSuffix !== null
        ? h(primitives.TextShimmer, {
            key: 'duration',
            className: 'tpcowork-running-duration',
          }, durationSuffix)
        : null));
  });
}
