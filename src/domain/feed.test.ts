import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import sample from '../test/feed-sample.json';
import received from '../test/feed-received-2026-10-28.json';
import extended from '../test/feed-extended-example.json';
import { isGraded, normalizeGrade, normalizeStoredRace, unnumberedRunners } from './feed';
import { formatRange, jockeyLine, matchTrack, mergeJockey, mergeRace, normalizeJockeyName, parseFeed, type FeedRace } from './feed';
import { feedRaceToDraft } from './feedDraft';
import { applyFeed, listFeedJockeys, listFeedRaces, listFeedTracks } from '../storage/db';
import { buildSnapshot } from './draft';
import { parseSnapshot } from './validate';

const T = '2026-10-28T20:00:00+09:00';
const clone = () => structuredClone(sample) as typeof sample & Record<string, unknown>;
const parsed = (v: unknown) => {
  const r = parseFeed(v, T);
  if (!r.ok) throw new Error(r.errors.join('\n'));
  return r.feed;
};

describe('received JRA data (schema 1.0)', () => {
  it('1. imports the 7 runners and 21 mock wide pairs', () => {
    const f = parsed(sample);
    const race = f.races[0]!;
    expect(race.key).toBe('sample|2026-10-25|東京|2');
    expect(race.runners).toHaveLength(7);
    expect(race.runners[0]).toMatchObject({ horseNumber: 1, bracket: 1, name: 'アースグレイジング', weightKg: 55, jockey: '長浜鴻緒' });
    expect(race.wide?.pairs).toHaveLength(21);
    expect(race.wide?.isMock).toBe(true);
    expect(race.wide?.state).toBe('mock');
    expect(formatRange(race.wide!.pairs[0]!)).toBe('1.2〜1.6倍');
    expect(f.issues).toEqual([]);
  });

  it('2. sample and mock data never become real analysis data', () => {
    const f = parsed(sample);
    const { draft, notes } = feedRaceToDraft(f.races[0]!, f.tracks);
    expect(draft.isDemo).toBe(true);
    expect(draft.horses.every((h) => h.id.startsWith('demo-'))).toBe(true);
    expect(draft.odds).toBeNull();
    expect(notes.join()).toContain('仮データ');
    // The draft is a valid demo snapshot; real snapshots refuse demo ids.
    expect(parseSnapshot(buildSnapshot(draft)).ok).toBe(true);
    const asReal = { ...f.races[0]!, sample: false, wide: { ...f.races[0]!.wide!, isMock: true } };
    expect(feedRaceToDraft(asReal as FeedRace, f.tracks).draft.odds).toBeNull();
  });

  it('2b. the 10/23 going is reference information for the 10/25 race', () => {
    const f = parsed(sample);
    const m = matchTrack(f.tracks, f.races[0]!)!;
    expect(m.current).toBe(false);
    expect(m.reason).toContain('レース当日');
    const { draft } = feedRaceToDraft(f.races[0]!, f.tracks);
    expect(draft.items.track.text).toContain('【参考・過去情報】');
    expect(draft.items.track.text).toContain('クッション値：未取得');
    expect(draft.items.track.text).toContain('含水率（測定時刻：未取得）');
  });

  it('3. accepts null cushion value and null measurement times', () => {
    const f = parsed(sample);
    expect(f.tracks[0]).toMatchObject({ cushionValue: null, cushionMeasuredAt: null, moistureMeasuredAt: null, goingAsOf: '2026-10-23T12:00:00+09:00' });
  });

  it('4. odds "取得未完了 / is_mock=false / pairs=[]" still imports the entries', () => {
    const v = clone();
    v.races[0]!.wide_odds = { ...v.races[0]!.wide_odds, status: '取得未完了', is_mock: false, pairs: [] };
    const f = parsed(v);
    expect(f.races[0]!.runners).toHaveLength(7);
    expect(f.races[0]!.wide).toMatchObject({ state: 'partial', isMock: false, pairs: [] });
    const { draft, notes } = feedRaceToDraft(f.races[0]!, f.tracks);
    expect(draft.horses).toHaveLength(7);
    expect(notes.join()).toContain('未取得');
  });

  it('5. re-importing the same data updates instead of duplicating', async () => {
    await applyFeed(parsed(sample));
    const second = await applyFeed(parsed(sample));
    expect(second).toMatchObject({ added: 0, updated: 1 });
    const races = await listFeedRaces();
    expect(races.filter((r) => r.key === 'sample|2026-10-25|東京|2')).toHaveLength(1);
    expect(races[0]!.runners).toHaveLength(7);
    expect(await listFeedTracks()).toHaveLength(1);
  });

  it('6. detects unknown horse numbers, same-horse pairs, min > max and duplicate pairs', () => {
    const v = clone();
    const pairs = v.races[0]!.wide_odds.pairs as { horse_number_1: number; horse_number_2: number; odds_min: number | null; odds_max: number | null }[];
    pairs.push({ horse_number_1: 1, horse_number_2: 9, odds_min: 2, odds_max: 3 });
    pairs.push({ horse_number_1: 3, horse_number_2: 3, odds_min: 2, odds_max: 3 });
    pairs.push({ horse_number_1: 4, horse_number_2: 5, odds_min: 9, odds_max: 3 });
    pairs.push({ horse_number_1: 2, horse_number_2: 1, odds_min: 1.3, odds_max: 1.7 });
    const f = parsed(v);
    const msgs = f.issues.map((i) => i.message).join('\n');
    expect(msgs).toContain('同じ馬番どうし');
    expect(msgs).toContain('下限 9 が上限 3 を超えています');
    expect(msgs).toContain('重複');
    const { race, issues } = mergeRace(undefined, f.races[0]!);
    expect(issues.map((i) => i.message).join()).toContain('ワイド 1-9：出走馬にない馬番');
    expect(race.wide!.pairs).toHaveLength(21);
    expect(race.wide!.pairs.every((p) => p.a < p.b)).toBe(true);
  });

  it('rejects duplicated horse numbers in a race, keeps other races, and never uses bracket as a key', () => {
    const v = clone();
    const other = structuredClone(v.races[0]!);
    other.race_number = 3;
    other.race_key = 'anything';
    other.runners[1]!.horse_number = 1;
    v.races.push(other);
    const f = parsed(v);
    expect(f.races).toHaveLength(1);
    expect(f.issues[0]!.message).toContain('馬番 1 が出走馬に2回');
    const v2 = clone();
    v2.races[0]!.runners[1]!.bracket = 1; // same 枠 for two horses is valid
    expect(parsed(v2).races[0]!.runners).toHaveLength(7);
  });

  it('keeps previous values when a later import is partial, and marks them', () => {
    const first = parsed(sample).races[0]!;
    const v = clone();
    v.races[0]!.runners = [];
    v.races[0]!.start_time_jst = null as unknown as string;
    v.races[0]!.wide_odds = { ...v.races[0]!.wide_odds, status: '取得未完了', is_mock: false, pairs: [] };
    const { race, issues } = mergeRace(first, parsed(v).races[0]!);
    expect(race.runners).toHaveLength(7);
    expect(race.runnersRetained).toBe(true);
    expect(race.startTime).toBe('10:20');
    expect(race.retainedFields).toContain('発走時刻');
    expect(race.wide!.pairs).toHaveLength(21);
    expect(race.wide!.retained).toBe(true);
    expect(race.wide!.latestAttempt?.state).toBe('partial');
    expect(issues.map((i) => i.message).join()).toContain('前回の出走表');
  });

  it('does not decide old vs new when odds times are unknown, and mock never replaces real odds', () => {
    const base = parsed(sample).races[0]!;
    const real = { ...base, wide: { ...base.wide!, isMock: false, state: 'complete' as const } };
    const mock = mergeRace(real, base);
    expect(mock.race.wide!.isMock).toBe(false);
    const same = mergeRace(real, real);
    expect(same.race.wide!.orderUnknown).toBeFalsy();
    expect(same.race.previousWide ?? null).toBeNull();
    const again = mergeRace(real, { ...real, wide: { ...real.wide, pairs: real.wide.pairs.slice(0, 3) } });
    expect(again.race.wide!.orderUnknown).toBe(true);
    expect(again.race.previousWide!.pairs).toHaveLength(21);
  });

  it('ignores unknown fields with a warning; rejects bad URLs and wrong schema versions', () => {
    const extra = parseFeed({ ...clone(), extra: 1 }, T);
    expect(extra.ok).toBe(true);
    expect(extra.ok && extra.feed.issues[0]!.message).toContain('extra');
    const v = clone();
    v.races[0]!.source_url = 'javascript:alert(1)';
    expect(parseFeed(v, T).ok).toBe(false);
    const r = parseFeed({ ...clone(), schema_version: '2.0' }, T);
    expect(r.ok === false && r.errors.join()).toContain('1.0');
  });

  it('accepts the file received on 2026-10-28 (no is_mock, extra documentation fields)', () => {
    const f = parsed(received);
    const race = f.races[0]!;
    expect(race.runners).toHaveLength(7);
    expect(race.wide).toMatchObject({ state: 'partial', isMock: false, mockUnstated: true, pairs: [] });
    const warn = f.issues.find((i) => i.where === 'ファイル全体')!;
    expect(warn.level).toBe('warning');
    expect(warn.message).toContain('wide_odds_record_template');
    expect(warn.message).toContain('claude_code_instructions');
    expect(f.tracks[0]).toMatchObject({ cushionValue: null, moistureMeasuredAt: null });
    const { draft, notes } = feedRaceToDraft(race, f.tracks);
    expect(draft.isDemo).toBe(true);
    expect(draft.horses).toHaveLength(7);
    expect(draft.odds).toBeNull();
    expect(notes.join()).toContain('未取得');
  });

  it('keeps per-pair time and source (template format) and uses them for the odds time', () => {
    const v = structuredClone(received) as unknown as { sample: boolean; races: { wide_odds: Record<string, unknown> }[] };
    v.sample = false;
    v.races[0]!.wide_odds = {
      ...v.races[0]!.wide_odds,
      status: '取得済み',
      is_mock: false,
      pairs: [
        { horse_number_1: 2, horse_number_2: 1, odds_min: 1.5, odds_max: 2.1, source_updated_at_jst: '2026-11-01T09:30:00+09:00', source_url: 'https://www.jra.go.jp/odds' },
        { horse_number_1: 1, horse_number_2: 3, odds_min: 3.0, odds_max: 4.0, source_updated_at_jst: '2026-11-01T09:00:00+09:00', source_url: 'https://www.jra.go.jp/odds' },
      ],
    };
    const f = parsed(v);
    expect(f.races[0]!.wide!.pairs[0]).toMatchObject({ a: 1, b: 2, updatedAt: '2026-11-01T09:30:00+09:00' });
    const { draft, notes } = feedRaceToDraft(f.races[0]!, f.tracks);
    expect(draft.isDemo).toBe(false);
    expect(draft.odds?.wide).toHaveLength(2);
    expect(draft.odds?.asOf).toBe('2026-11-01T09:00:00+09:00');
    expect(notes.join()).toContain('最も古い時点');
  });

  it('extended format: past runs, 単勝オッズ・人気, 出走取消', () => {
    const f = parsed(extended);
    const race = f.races[0]!;
    expect(race.winOddsUpdatedAt).toBe('2026-10-31T20:55:00+09:00');
    expect(race.runners[0]).toMatchObject({ winOdds: 3.2, popularity: 1, scratched: false });
    expect(race.runners[0]!.pastRuns).toHaveLength(2);
    expect(race.runners[2]).toMatchObject({ scratched: true, winOdds: null });
    expect(race.runners[3]).toMatchObject({ scratched: null, winOdds: null, pastRuns: [] });

    const asReal = { ...race, sample: false };
    const { draft, notes } = feedRaceToDraft(asReal, f.tracks);
    expect(draft.horses.find((h) => h.number === 3)?.scratched).toBe(true);
    expect(draft.odds?.win).toEqual([
      { horseId: 'h01', odds: 3.2 },
      { horseId: 'h02', odds: 5.8 },
    ]);
    expect(draft.odds?.wide).toHaveLength(3);
    expect(draft.odds?.asOf).toBe('2026-10-31T20:50:00+09:00'); // older of 単勝 20:55 and ワイド 20:50
    expect(notes.join()).toContain('古い方を基準');
    const past = draft.items.past.text!;
    expect(past).toContain('1 テストアルファ');
    expect(past).toContain('1走前：2026-09-28 中山 架空特別（3勝クラス） 芝1600m 良 16頭3番2人気 1着 1:33.4（0.2） 通過3-3 上がり33.8');
    expect(past).toContain('中止 ?（?）'); // unknown values stay unknown
    expect(past).toContain('過去成績なし／未取得：馬番 2・3・4');
    expect(draft.items.entries.text).toContain('テストチャーリー（出走取消）');
    expect(parseSnapshot(buildSnapshot(asReal.sample ? draft : draft)).ok).toBe(true);
  });

  it('warns about a scratched horse with odds and odds without a time', () => {
    const v = structuredClone(extended) as unknown as { races: { win_odds_updated_at_jst: string | null; runners: Record<string, unknown>[] }[] };
    v.races[0]!.runners[2]!.win_odds = 9.9;
    v.races[0]!.win_odds_updated_at_jst = null;
    const msgs = parsed(v).issues.map((i) => i.message).join();
    expect(msgs).toContain('出走取消の馬番 3 に単勝オッズ');
    expect(msgs).toContain('情報時点');
  });

  it('a partial re-import keeps past runs and 単勝 values with their earlier time', () => {
    const first = parsed(extended).races[0]!;
    const v = structuredClone(extended) as unknown as { races: { win_odds_updated_at_jst: string | null; runners: Record<string, unknown>[] }[] };
    for (const r of v.races[0]!.runners) {
      r.win_odds = null;
      r.past_runs = [];
    }
    v.races[0]!.win_odds_updated_at_jst = null;
    const { race } = mergeRace(first, parsed(v).races[0]!);
    expect(race.runners[0]).toMatchObject({ winOdds: 3.2 });
    expect(race.runners[0]!.pastRuns).toHaveLength(2);
    expect(race.runners[0]!.retained).toEqual(expect.arrayContaining(['単勝オッズ', '過去成績']));
    expect(race.winOddsUpdatedAt).toBe('2026-10-31T20:55:00+09:00');
  });

  it('races stored before the extension are read with empty new fields', () => {
    const old = parsed(sample).races[0]!;
    const legacy = { ...old, runners: old.runners.map(({ scratched: _s, winOdds: _w, popularity: _p, pastRuns: _r, ...rest }) => rest) } as unknown as FeedRace;
    delete (legacy as Partial<FeedRace>).winOddsUpdatedAt;
    const n = normalizeStoredRace(legacy);
    expect(n.runners[0]).toMatchObject({ scratched: null, winOdds: null, popularity: null, pastRuns: [] });
    expect(n.winOddsUpdatedAt).toBeNull();
    expect(() => feedRaceToDraft(n, [])).not.toThrow();
  });

  it('accepts runners whose 馬番 is not yet published, and blocks analysis until it is', () => {
    const v = structuredClone(extended) as unknown as { races: { runners: Record<string, unknown>[]; wide_odds: unknown }[] };
    for (const r of v.races[0]!.runners) {
      r.horse_number = null;
      r.bracket = null;
    }
    v.races[0]!.wide_odds = null;
    const f = parsed(v);
    const race = f.races[0]!;
    expect(race.runners).toHaveLength(4);
    expect(unnumberedRunners(race)).toHaveLength(4);
    expect(f.issues.map((i) => i.message).join()).toContain('4頭の馬番が未発表');
    const { draft, notes } = feedRaceToDraft(race, f.tracks);
    expect(draft.horses).toHaveLength(0);
    expect(notes[0]).toContain('馬番が未発表');

    // Re-import after 馬番 are published: matched by name, numbers filled, nothing duplicated.
    const numbered = parsed(extended).races[0]!;
    const merged = mergeRace(race, numbered).race;
    expect(merged.runners.map((r) => r.horseNumber)).toEqual([1, 2, 3, 4]);
    expect(unnumberedRunners(merged)).toHaveLength(0);
    // A later partial file without numbers keeps the published ones.
    const again = mergeRace(merged, race).race;
    expect(again.runners.map((r) => r.horseNumber)).toEqual([1, 2, 3, 4]);
  });

  it('turns out-of-range past-run values into 未取得 with a warning instead of rejecting the file', () => {
    const v = structuredClone(extended) as unknown as { collection_notes: string[]; races: { runners: { past_runs?: Record<string, unknown>[] }[] }[] };
    v.races[0]!.runners[0]!.past_runs![0]!.distance_m = 3;
    v.races[0]!.runners[0]!.past_runs![0]!.body_weight_kg = 4780;
    v.collection_notes = Array.from({ length: 91 }, (_, i) => `メモ${i}`);
    const f = parsed(v);
    const p = f.races[0]!.runners[0]!.pastRuns[0]!;
    expect(p.distance_m).toBeNull();
    expect(p.body_weight_kg).toBeNull();
    expect(p.last_3f).toBe(33.8);
    const msgs = f.issues.map((i) => i.message).join();
    expect(msgs).toContain('距離に範囲外の値が1件');
    expect(msgs).toContain('馬体重に範囲外の値が1件');
  });

  it('race-day 馬体重, pedigree, trainer and the official result', () => {
    const race = parsed(extended).races[0]!;
    expect(race.bodyWeightAnnouncedAt).toBe('2026-11-01T14:40:00+09:00');
    expect(race.runners[0]).toMatchObject({ bodyWeightKg: 482, bodyWeightDiffKg: 4, sire: '架空サイアA', damSire: '架空ブルードA', trainer: '架空調教師A', trainerAffiliation: '美浦' });
    expect(race.runners[1]).toMatchObject({ dam: null, bodyWeightDiffKg: -6 });
    expect(race.result?.payouts?.wide[0]).toEqual({ a: 1, b: 4, yen: 350 });
    expect(race.result?.finishOrder[3]).toEqual({ horseNumber: 3, finish: '取消' });
    const { draft } = feedRaceToDraft({ ...race, sample: false }, []);
    expect(draft.items.entries.text).toContain('当日馬体重482kg（+4）');
    expect(draft.items.entries.text).toContain('当日馬体重456kg（-6）');
    expect(draft.items.entries.text).toContain('父：架空サイアA');
    expect(draft.items.entries.text).toContain('調教師：架空調教師A（美浦）');
    expect(draft.items.entries.text).toContain('当日馬体重は2026/11/01 14:40 JST発表');
    // A later file without result / body weight keeps them.
    const v = structuredClone(extended) as unknown as { races: Record<string, unknown>[] };
    delete v.races[0]!.result;
    delete v.races[0]!.body_weight_announced_at_jst;
    for (const ru of v.races[0]!.runners as Record<string, unknown>[]) delete ru.body_weight_kg;
    const merged = mergeRace(race, parsed(v).races[0]!).race;
    expect(merged.result?.status).toBe('確定');
    expect(merged.runners[0]).toMatchObject({ bodyWeightKg: 482 });
    expect(merged.bodyWeightAnnouncedAt).toBe('2026-11-01T14:40:00+09:00');
  });

  it('accepts long turf notes (watering, rainfall during the meeting) up to 2,000 characters', () => {
    const v = clone();
    (v.track_conditions[0] as Record<string, unknown>).turf_notes = 'あ'.repeat(1900);
    expect(parsed(v).tracks[0]!.turfNotes).toHaveLength(1900);
  });

  it('race grade: normalized (Ｇ３→GIII), kept when a later file leaves it out, unknown stays null', () => {
    expect(['GI', 'G1', 'Ｇ１', 'GⅠ', 'g2', 'GⅢ', 'JG1', 'J・G2', 'L', 'OP', '', null].map(normalizeGrade)).toEqual(['GI', 'GI', 'GI', 'GI', 'GII', 'GIII', 'J・GI', 'J・GII', 'L', 'OP', null, null]);
    expect(['GI', 'J・GIII', 'L', 'OP', null].map(isGraded)).toEqual([true, true, false, false, false]);
    const f = parsed(extended);
    const race = f.races.find((r) => r.name.startsWith('テスト記念'))!;
    expect(race.grade).toBe('GIII');
    expect(f.races.filter((r) => r !== race).every((r) => r.grade === null)).toBe(true);
    expect(mergeRace(race, { ...race, grade: null }).race.grade).toBe('GIII');
  });

  it('accepts a track without the warning field (2026-12-06 afternoon file) as no warning', () => {
    const v = clone();
    delete (v.track_conditions[0] as Record<string, unknown>).warning;
    expect(parsed(v).tracks[0]!.warning).toBeNull();
  });

  it('accepts a descriptive course text (2026-10-31 evening file)', () => {
    const v = clone();
    (v.track_conditions[0] as Record<string, unknown>).course = 'Bコース（Aコースから直線部4メートル、曲線部3メートル外に内柵を設置）';
    expect(parsed(v).tracks[0]!.course).toContain('Bコース');
  });

  it('race-day page without a going time is race-day information (time unknown); an earlier time is not', () => {
    const t = parsed(sample).tracks[0]!;
    const race = { sample: true, venue: '東京' as const, date: '2026-10-25' };
    expect(matchTrack([{ ...t, goingAsOf: null }], race)).toMatchObject({ current: true, reason: expect.stringContaining('発表時刻は不明') });
    expect(matchTrack([t], race)?.current).toBe(false); // 10/23 12:00 shown on the 10/25 page
    expect(matchTrack([{ ...t, goingAsOf: null, pageRaceDate: '2026-10-24' }], race)?.current).toBe(false);
  });

  it('jockey season stats: parsed, matched by normalized name, shown in the entries with time and source', async () => {
    const v = structuredClone(extended) as unknown as Record<string, unknown>;
    v.jockey_stats = [
      { name: '★架空騎手Ａ', year: 2026, rides: 400, first: 60, second: 50, third: 40, as_of_jst: '2026-10-31T18:00:00+09:00', source_url: 'https://www.jra.go.jp/datafile/leading/' },
    ];
    const f = parsed(v);
    expect(f.issues.filter((i) => i.message.includes('jockey'))).toEqual([]);
    expect(f.jockeys).toHaveLength(1);
    expect(normalizeJockeyName('▲ 架空騎手Ａ')).toBe('架空騎手A');
    expect(jockeyLine(f.jockeys[0]!)).toBe('2026年 騎乗400・1着60（勝率15.0%・複勝率37.5%）2026/10/31 18:00 JST時点');
    const { draft } = feedRaceToDraft(f.races[0]!, f.tracks, f.jockeys);
    expect(draft.items.entries.text).toContain('騎手成績：2026年 騎乗400・1着60');
    expect(draft.items.entries.text).toContain('騎手成績：未取得'); // 架空騎手C has no record
    expect(draft.sources.some((x) => x.id === 'src-jockeys')).toBe(true);
    // A date alone (「12月4日現在」) is accepted and shown as a date.
    const d = structuredClone(v);
    (d.jockey_stats as { as_of_jst: string }[])[0]!.as_of_jst = '2026-12-04';
    const fd = parsed(d);
    expect(fd.issues.filter((i) => i.message.includes('jockey'))).toEqual([]);
    expect(jockeyLine(fd.jockeys[0]!)).toContain('2026/12/04時点');
    const dj = feedRaceToDraft(fd.races[0]!, fd.tracks, fd.jockeys).draft.sources.find((x) => x.id === 'src-jockeys');
    expect(dj?.asOf).toBe('2026-12-04T00:00:00+09:00'); // the snapshot schema needs a full ISO time
    expect(mergeJockey(fd.jockeys[0]!, { ...fd.jockeys[0]!, asOf: '2026-12-04T10:00:00+09:00', first: 1 }).first).toBe(60);
    // Without stats nothing is invented.
    expect(feedRaceToDraft(f.races[0]!, f.tracks).draft.items.entries.text).not.toContain('勝率');

    const res = await applyFeed(f);
    expect(res.jockeys).toBe(1);
    expect((await listFeedJockeys()).find((j) => j.name === '★架空騎手Ａ')).toMatchObject({ rides: 400, sample: true });
  });

  it('jockey stats: an older record does not replace a newer one; unknown counts keep known values', () => {
    const base = { key: 'live|X', sample: false, name: 'X', year: 2026, rides: 100, first: 10, second: 10, third: 10, asOf: '2026-10-31T18:00:00+09:00', sourceUrl: null, importedAt: T };
    expect(mergeJockey(base, { ...base, rides: 90, asOf: '2026-10-24T18:00:00+09:00' }).rides).toBe(100);
    expect(mergeJockey(base, { ...base, rides: 110, first: null, asOf: '2026-11-01T18:00:00+09:00' })).toMatchObject({ rides: 110, first: 10 });
    expect(jockeyLine({ ...base, rides: null, asOf: null })).toBe('2026年 騎乗不明・1着10（勝率不明・複勝率不明）時点不明');
  });
});
