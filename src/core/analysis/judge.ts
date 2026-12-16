import type {
  Beatmap, EffectiveDifficulty, Frame, HitObject, JudgeRules, Judgment, JudgmentKind, KeyPress, ModProfile, ReplayAnalysis,
  SimulatedCounts, SliderBreak,
} from '../types';
import { effectiveDifficulty } from '../beatmap/difficulty';
import { STABLE_RULES, toProfile } from '../replay/mods';
import { cursorPositionAt } from '../replay/frames';
import { extractKeyPresses } from '../replay/keyPresses';
import { decomposeAim, movementOrigin } from './aim';
import { judgeSliderChecks, sliderJudgmentKind } from './slider';

export const MISS_REASON = {
  early: '过早按键',
  aimOut: (px: number) => `Aim 偏出圆圈（最近一次偏了 ${px.toFixed(1)} px）`,
  cursorOnButNoTap: '光标到位但漏按',
  cursorOffAndNoTap: '未拉到位且漏按',
  sliderHead: (reason: string) => `滑条头：${reason}`,
  forcedByLater: '先击打了后面的物件，被判为 Miss（lazer 判定顺序）',
} as const;

interface Pending {
  obj: HitObject;
  outside: KeyPress | null;
}

function judgmentFor(absErr: number, eff: EffectiveDifficulty): JudgmentKind | null {
  if (absErr <= eff.hw300) return '300';
  if (absErr <= eff.hw100) return '100';
  if (absErr <= eff.hw50) return '50';
  return null;
}

/**
 * Approximate judgement (§5.4). Heads: notelock on the earliest unjudged object, presses outside the
 * circle are ignored (the player may re-tap), early-press miss window of 400 ms, timeout at time + hw50.
 * Sliders follow stable: any head hit inside hw50 counts, the body is judged by follow tracking on
 * ticks / repeats / the tail check, and the result is the share of parts hit. A missed head, tick or
 * repeat is a slider break unless the whole slider is a miss. Spinners produce SKIP.
 *
 * lazer rules (`rules.client === 'lazer'`): the tail uses lazer's leniency window; without Classic's
 * "no slider head accuracy" the slider result is the head's timing result; without Classic's note lock
 * presses follow StartTimeOrderedHitPolicy — the earliest hovered object takes the press, it is blocked
 * only while the previous circle is unjudged and its start time is still ahead, and hitting it forces
 * every earlier unjudged circle to miss.
 * O(presses × visible objects + frames inside sliders).
 */
export function judgeReplay(
  beatmap: Beatmap, frames: Frame[], presses: KeyPress[], eff: EffectiveDifficulty, rules: JudgeRules = STABLE_RULES,
): Judgment[] {
  const lazer = rules.client === 'lazer';
  const headAccuracy = lazer && rules.sliderHeadAccuracy;
  const orderedPolicy = lazer && !rules.classicNoteLock;
  const objects = beatmap.hitObjects;
  const results: (Judgment | undefined)[] = new Array(objects.length);
  const queue: Pending[] = [];
  const end = frames.at(-1)?.time ?? -Infinity;
  // An explicit press can settle a head before its timestamp. Never synthesize
  // a timeout or a slider body beyond the recording.
  const skipped = (obj: HitObject): Judgment => ({
    noteIndex: obj.index, noteTime: obj.time, noteX: obj.x, noteY: obj.y, objectType: obj.type,
    judgment: 'SKIP', pressed: false, hitTime: null, hitX: obj.x, hitY: obj.y, timeError: null,
    radialOffset: 0, longitudinalOffset: null, lateralOffset: null, isOveraim: false, isUnderaim: false,
    keyUsed: null, missReason: '', slider: null,
  });

  const base = (obj: HitObject) => {
    const origin = movementOrigin(objects, obj.index);
    return { origin, target: { x: obj.x, y: obj.y } };
  };

  /** Circles pass through; sliders get their body judged and the overall stable result. */
  const settle = (obj: HitObject, j: Judgment, headHit: boolean): Judgment => {
    if (obj.type !== 'slider' || !obj.slider) return j;
    const checks = judgeSliderChecks(obj, frames, eff.radius, lazer);
    if (checks.some(c => c.time > end)) return skipped(obj);
    let hitParts = headHit ? 1 : 0;
    for (const c of checks) if (c.hit) hitParts++;
    const totalParts = checks.length + 1;
    const judgment = headAccuracy ? j.judgment : sliderJudgmentKind(hitParts, totalParts);
    let brk: SliderBreak | null = null;
    if (judgment !== 'MISS') {
      if (!headHit) brk = { time: obj.time, x: obj.x, y: obj.y, reason: MISS_REASON.sliderHead(j.missReason) };
      else {
        const c = checks.find((x) => !x.hit && x.kind !== 'tail');
        if (c) brk = { time: c.time, x: c.x, y: c.y, reason: c.reason };
      }
    }
    return {
      ...j,
      judgment,
      missReason: judgment === 'MISS' ? j.missReason : '',
      slider: { headHit, checks, hitParts, totalParts, break: brk },
    };
  };

  for (const obj of objects) {
    if (obj.type === 'spinner') results[obj.index] = skipped(obj);
    else queue.push({ obj, outside: null });
  }

  const finishHit = (p: Pending, press: KeyPress, kind: JudgmentKind, reason: string) => {
    const { origin, target } = base(p.obj);
    const aim = decomposeAim(origin, target, { x: press.x, y: press.y });
    results[p.obj.index] = settle(p.obj, {
      noteIndex: p.obj.index, noteTime: p.obj.time, noteX: p.obj.x, noteY: p.obj.y, objectType: p.obj.type,
      judgment: kind, pressed: true, hitTime: press.time, hitX: press.x, hitY: press.y,
      timeError: press.time - p.obj.time, ...aim, keyUsed: press.key, missReason: reason, slider: null,
    }, kind !== 'MISS');
  };

  const finishTimeout = (p: Pending, forced = false) => {
    const { origin, target } = base(p.obj);
    if (p.obj.time > end) {
      results[p.obj.index] = skipped(p.obj);
      return;
    }
    const cur = p.outside ?? cursorPositionAt(frames, p.obj.time) ?? target;
    const dist = Math.hypot(cur.x - target.x, cur.y - target.y);
    let reason: string;
    if (forced) reason = MISS_REASON.forcedByLater;
    else if (p.outside) reason = MISS_REASON.aimOut(dist);
    else reason = dist <= eff.radius ? MISS_REASON.cursorOnButNoTap : MISS_REASON.cursorOffAndNoTap;
    results[p.obj.index] = settle(p.obj, {
      noteIndex: p.obj.index, noteTime: p.obj.time, noteX: p.obj.x, noteY: p.obj.y, objectType: p.obj.type,
      judgment: 'MISS', pressed: false, hitTime: null, hitX: cur.x, hitY: cur.y, timeError: null,
      ...decomposeAim(origin, target, cur), outsidePress: !!p.outside, keyUsed: p.outside?.key ?? null, missReason: reason, slider: null,
    }, false);
  };

  const done = new Array<boolean>(queue.length).fill(false);
  let head = 0;
  /** Skips judged objects and times out the ones whose late window closed before `time`. */
  const advance = (time: number) => {
    while (head < queue.length && (done[head] || time > queue[head].obj.time + eff.hw50)) {
      if (!done[head]) finishTimeout(queue[head]);
      done[head++] = true;
    }
  };
  const hit = (i: number, press: KeyPress, err: number) => {
    const kind = judgmentFor(Math.abs(err), eff);
    if (kind) finishHit(queue[i], press, kind, '');
    else finishHit(queue[i], press, 'MISS', MISS_REASON.early);
    done[i] = true;
  };
  const noteOutside = (press: KeyPress) => {
    const first = queue[head];
    if (Math.abs(press.time - first.obj.time) <= eff.hw50) first.outside = press;
  };

  /** stable notelock: only the earliest unjudged object can take the press. */
  const stablePress = (press: KeyPress) => {
    const p = queue[head];
    const err = press.time - p.obj.time;
    if (err < -eff.earlyMissWindow) return;
    if (Math.hypot(press.x - p.obj.x, press.y - p.obj.y) > eff.radius) {
      if (Math.abs(err) <= eff.hw50) p.outside = press;
      return;
    }
    hit(head, press, err);
  };

  /** lazer StartTimeOrderedHitPolicy. */
  const orderedPress = (press: KeyPress) => {
    let target = -1;
    for (let i = head; i < queue.length && queue[i].obj.time - eff.preempt <= press.time; i++) {
      const o = queue[i].obj;
      if (!done[i] && Math.hypot(press.x - o.x, press.y - o.y) <= eff.radius) {
        target = i;
        break;
      }
    }
    if (target < 0) return noteOutside(press);
    const p = queue[target];
    const err = press.time - p.obj.time;
    // The hovered object swallows the press even when it is too early to judge, or when it shakes.
    if (err < -eff.earlyMissWindow) return;
    let blocker = target - 1;
    while (blocker >= 0 && queue[blocker].obj.time >= p.obj.time) blocker--;
    if (blocker >= 0 && !done[blocker] && press.time < queue[blocker].obj.time) return noteOutside(press);
    hit(target, press, err);
    for (let k = head; k < target; k++) {
      if (done[k]) continue;
      finishTimeout(queue[k], true);
      done[k] = true;
    }
  };

  for (const press of presses) {
    advance(press.time);
    if (head >= queue.length) break;
    if (orderedPolicy) orderedPress(press);
    else stablePress(press);
  }
  advance(Infinity);

  return results as Judgment[];
}

export function countSimulated(judgments: Judgment[]): SimulatedCounts {
  const c: SimulatedCounts = { c300: 0, c100: 0, c50: 0, cMiss: 0, sliderBreaks: 0 };
  for (const j of judgments) {
    if (j.judgment === '300') c.c300++;
    else if (j.judgment === '100') c.c100++;
    else if (j.judgment === '50') c.c50++;
    else if (j.judgment === 'MISS') c.cMiss++;
    if (j.slider?.break) c.sliderBreaks++;
  }
  return c;
}

export function analyzeReplay(beatmap: Beatmap, frames: Frame[], mods: number | ModProfile): ReplayAnalysis {
  const profile = toProfile(mods);
  const effective = effectiveDifficulty(beatmap, profile);
  const keyPresses = extractKeyPresses(frames);
  const judgments = judgeReplay(beatmap, frames, keyPresses, effective, profile.rules);
  return { rules: profile.rules, effective, keyPresses, judgments, simulated: countSimulated(judgments) };
}
