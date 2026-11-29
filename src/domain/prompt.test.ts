import { describe, expect, it } from 'vitest';
import { buildAnalysisPrompt, buildNotePrompt, NOTE_FOOTER } from './prompt';
import { goodResponse, realSnapshot } from '../test/fixtures';
import type { SavedAnalysis } from './schema';

describe('prompts', () => {
  it('embeds the validated snapshot in the analysis template', () => {
    const s = realSnapshot({ name: 'テスト$&記念' });
    const p = buildAnalysisPrompt(s);
    expect(p).not.toContain('{{RACE_SNAPSHOT_JSON}}');
    expect(p).toContain(s.snapshotId);
    expect(p).toContain('テスト$&記念');
    expect(p.startsWith('あなたは出典を明示する競馬分析担当です。')).toBe(true);
  });

  it('asks for a full ranking, popularity gaps, jockey changes and bets that survive one horse failing', () => {
    const p = buildAnalysisPrompt(realSnapshot());
    expect(p).toContain('全出走馬（出走取消を除く）を評価する');
    expect(p).toContain('【人気との差】');
    expect(p).toContain('乗り替わり');
    expect(p).toContain('馬場の内外差');
    expect(p).toContain('外国馬など過去成績に未取得が多い馬');
    expect(p).toContain('特定の1頭が4着以下になっただけで全部外れる構成にしない');
    expect(p.indexOf('精度を上げるための追加ルール')).toBeLessThan(p.indexOf('以下のJSON構造に従ってJSONのみ返す。'));
    expect(p).toContain('当たっても赤字');
    expect(p).toContain('予算を使い切る必要はない');
    expect(p.indexOf('損失を抑えるための追加ルール')).toBeLessThan(p.indexOf('以下のJSON構造に従ってJSONのみ返す。'));
  });

  it('budget policy: flexible by default, full budget when asked (no placeholder left)', () => {
    const s = realSnapshot();
    const flex = buildAnalysisPrompt(s);
    const all = buildAnalysisPrompt(s, { spendAll: true });
    for (const p of [flex, all]) expect(p).not.toContain('{{BUDGET_POLICY}}');
    expect(flex).toContain('全額使用を強制しない');
    expect(flex).not.toContain('全額配分し、残さない');
    expect(all).toContain('予算（budget）を全額配分し、残さない');
    expect(all).not.toContain('予算を使い切る必要はない');
    expect(all).toContain('当たっても赤字');
    expect(all.indexOf('全額を使うときのルール')).toBeLessThan(all.indexOf('以下のJSON構造に従ってJSONのみ返す。'));
  });

  it('note prompt ends exactly with the footer and nothing after it', () => {
    const s = realSnapshot();
    const saved: SavedAnalysis = {
      id: 'a-1', raceKey: s.race.id, version: 1, kind: 'original', parentId: null, isDemo: false,
      createdAt: '2026-11-01T10:00:00+09:00', snapshot: s, response: goodResponse(s), noteArticle: null,
    };
    const p = buildNotePrompt(saved);
    expect(p.endsWith(NOTE_FOOTER)).toBe(true);
    expect(p.slice(p.length - NOTE_FOOTER.length)).toBe(NOTE_FOOTER);
    expect(NOTE_FOOTER.startsWith('出力はnoteに投稿するためのMarkdown形式でお願いします。')).toBe(true);
    expect(NOTE_FOOTER.endsWith('外側を ````markdown にしてください）')).toBe(true);
    expect(p).not.toContain('{{VALIDATED_REPORT_JSON}}');
  });
});
