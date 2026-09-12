// 剖面标注属性面板（docs/seismic-facies-plan.md §12，移植自 PaleolithoSystem
// SectionAnnotate.tsx 的属性部分，去掉概念级联——本平台无本体库）：
// 受控词表（必填三项）+ 置信度滑块 + 把握度三档（确认前必填，系统不代填）+
// 保存(draft)/确认(confirmed)/删除/取消。K-means「圈相」建议经 prefillSf 预填。
import { useState } from 'react';
import {
  SEISMIC_FACETS,
  SF_FACET_LABELS,
  SF_ORDER,
  SF_REQUIRED,
} from '../../shared/seismicFacets';
import type { SeismicAnnotation, ShapeTool } from '../types';
import {
  createSeismicAnnotation,
  deleteSeismicAnnotation,
  patchSeismicAnnotation,
} from '../../services/seismic';

interface SectionAttrPanelProps {
  filename: string;
  tool: ShapeTool;
  pts: Array<[number, number]>;
  section: unknown;
  editing: SeismicAnnotation | null;
  /** 无监督分类的观察属性建议（仅新建时生效）。 */
  prefillSf?: Record<string, string>;
  onDone: () => void;
  onCancel: () => void;
}

const CERTAINTY = ['确定', '较确定', '存疑'];

export default function SectionAttrPanel(props: SectionAttrPanelProps) {
  const { filename, tool, pts, section, editing, prefillSf, onDone, onCancel } = props;
  const [sf, setSf] = useState<Record<string, string>>(
    editing?.sf ? { ...editing.sf } : { ...(prefillSf ?? {}) },
  );
  const [confidence, setConfidence] = useState(editing?.confidence ?? 0.8);
  // 把握度无默认值，系统不得代填（FR-QA-005）——初值为空，由标注者选择
  const [annConf, setAnnConf] = useState<string>(editing?.certainty ?? '');
  const [description, setDescription] = useState(editing?.description ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const save = async (asStatus?: 'confirmed'): Promise<void> => {
    const missing = SF_REQUIRED.filter((k) => !sf[k]);
    if (missing.length) {
      setErr(`请填写必填观察属性: ${missing.map((k) => SF_FACET_LABELS[k] ?? k).join('、')}`);
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      if (editing) {
        const r = await patchSeismicAnnotation(editing.id, {
          sf,
          confidence,
          ...(annConf ? { certainty: annConf } : {}),
          ...(asStatus ? { status: asStatus } : {}),
          description: description || null,
        });
        if (!r.ok) {
          setErr(r.error ?? '保存失败');
          return;
        }
      } else {
        const r = await createSeismicAnnotation({
          name: filename,
          kind: tool,
          section,
          pts,
          sf,
          confidence,
          // 无监督建议预填保存 → 直接以 draft 存（确认仍需人工把握度）
          status: asStatus ?? 'draft',
          ...(annConf ? { certainty: annConf } : {}),
          ...(description ? { description } : {}),
        });
        if (!r.ok || r.id === undefined) {
          setErr(r.error ?? '保存失败');
          return;
        }
      }
      onDone();
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (): Promise<void> => {
    if (!editing) return;
    setBusy(true);
    const r = await deleteSeismicAnnotation(editing.id);
    if (!r.ok) {
      setErr(r.error ?? '删除失败');
      setBusy(false);
      return;
    }
    onDone();
  };

  const selectCls = 'rounded border border-stone-300 bg-white px-1.5 py-1 text-xs w-full';

  return (
    <div className="secattr absolute top-2 right-2 z-20 w-72 max-h-[calc(100%-16px)] overflow-y-auto rounded-lg bg-white/95 backdrop-blur shadow-xl border border-stone-200 p-3 text-left space-y-2">
      <strong className="text-sm text-oil-deep">
        {editing ? `剖面标注 #${editing.id}${editing.status === 'confirmed' ? '（已确认）' : ''}` : `新建剖面标注（${{ point: '点', line: '线', polygon: '面' }[tool]}）`}
      </strong>
      <p className="text-[11px] text-stone-500">地震相观察描述（* 必填）</p>
      {!editing && prefillSf && (
        <p className="text-[11px] text-amber-700 bg-amber-50 rounded px-2 py-1">
          已按无监督类别预填振幅/连续性/频率——请核对，反射结构需人工判识
        </p>
      )}
      <div className="space-y-1.5">
        {SF_ORDER.map((k) => {
          const required = (SF_REQUIRED as readonly string[]).includes(k);
          return (
            <label key={k} className="flex items-center gap-1.5 text-xs">
              <span className={`w-16 shrink-0 ${required ? 'text-oil-red font-medium' : 'text-stone-500'}`}>
                {SF_FACET_LABELS[k]}{required ? '*' : ''}
              </span>
              <select className={selectCls} value={sf[k] ?? ''}
                onChange={(e) => setSf((prev) => ({ ...prev, [k]: e.target.value }))}>
                <option value="">—</option>
                {SEISMIC_FACETS[k].map((o) => (
                  <option key={o} value={o}>{o}</option>
                ))}
              </select>
            </label>
          );
        })}
      </div>
      <label className="flex items-center gap-2 text-xs text-stone-600">
        置信度 {(confidence * 100).toFixed(0)}%
        <input type="range" className="flex-1" min={0} max={1} step={0.05} value={confidence}
          onChange={(e) => setConfidence(Number(e.target.value))} />
      </label>
      <div className="flex items-center gap-2 text-xs text-stone-600">
        <span className="shrink-0">把握度{!annConf && <span className="text-oil-red">（确认前必填）</span>}</span>
        <span className="flex rounded overflow-hidden border border-stone-300">
          {CERTAINTY.map((v) => (
            <button key={v} type="button"
              className={`px-2 py-1 ${annConf === v ? 'bg-oil-red text-white' : 'bg-white hover:bg-stone-100'}`}
              onClick={(e) => {
                e.preventDefault();
                setAnnConf(v);
              }}>{v}</button>
          ))}
        </span>
      </div>
      <textarea className="w-full rounded border border-stone-300 px-2 py-1 text-xs" rows={2}
        placeholder="备注（可选）" value={description}
        onChange={(e) => setDescription(e.target.value)} />
      {err && <p className="text-xs text-red-600 bg-red-50 rounded px-2 py-1">{err}</p>}
      <div className="flex gap-2 pt-1">
        <button type="button" disabled={busy}
          className="flex-1 rounded bg-oil-deep text-white px-2 py-1.5 text-xs hover:bg-stone-800 disabled:opacity-50"
          onClick={() => void save()}>{editing ? '保存' : '保存标注'}</button>
        <button type="button" disabled={busy || !annConf} title={annConf ? '' : '确认前必填（把握度）'}
          className="flex-1 rounded bg-oil-red text-white px-2 py-1.5 text-xs hover:bg-oil-red-dark disabled:opacity-50"
          onClick={() => void save('confirmed')}>确认</button>
        {editing && (
          <button type="button" disabled={busy}
            className="rounded border border-red-300 text-red-600 px-2 py-1.5 text-xs hover:bg-red-50 disabled:opacity-50"
            onClick={() => void remove()}>删除</button>
        )}
        <button type="button" disabled={busy}
          className="rounded border border-stone-300 text-stone-600 px-2 py-1.5 text-xs hover:bg-stone-100 disabled:opacity-50"
          onClick={onCancel}>取消</button>
      </div>
    </div>
  );
}
