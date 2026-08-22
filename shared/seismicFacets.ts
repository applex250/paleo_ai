// 地震相观察属性受控词表（前后端共享，地震相功能 docs/seismic-facies-plan.md §5）。
// 移植自 PaleolithoSystem SEISMIC_FACETS / SF_REQUIRED（annotations_api.py），
// 语义：point/line/polygon 标注必填 amplitude/continuity/config 三项；roi（完备区）无需属性。
export const SEISMIC_FACETS: Record<string, string[]> = {
  amplitude: ['高振幅', '中振幅', '低振幅', '变振幅'],
  continuity: ['连续', '较连续', '断续'],
  frequency: ['高频', '中频', '低频', '变频'],
  config: [
    '平行', '亚平行', '发散', '前积(S形)', '前积(斜交)',
    '前积(叠瓦)', '丘状', '波状', '杂乱', '空白',
  ],
  form: ['席状', '席状披盖', '楔状', '透镜状', '丘形', '充填型'],
};

export const SF_REQUIRED = ['amplitude', 'continuity', 'config'] as const;

/** 下拉渲染顺序（必填项前置标注 * 由 SF_REQUIRED 推导）。 */
export const SF_ORDER = ['amplitude', 'continuity', 'frequency', 'config', 'form'] as const;

export const SF_FACET_LABELS: Record<string, string> = {
  amplitude: '振幅',
  continuity: '连续性',
  frequency: '频率',
  config: '反射结构',
  form: '外部形态',
};

export interface FacetsCheckOk {
  ok: true;
  value: Record<string, string>;
}
export interface FacetsCheckErr {
  ok: false;
  error: string;
}

/** 校验观察属性对象：键限定词表、值必须在词表内、必填三项非空；多余键拒绝。 */
export function checkSeismicFacets(sf: unknown, requireAll: boolean): FacetsCheckOk | FacetsCheckErr {
  if (sf == null) {
    if (requireAll) {
      return { ok: false, error: '缺少地震相观察属性' };
    }
    return { ok: true, value: {} };
  }
  if (typeof sf !== 'object' || Array.isArray(sf)) {
    return { ok: false, error: '观察属性必须是对象' };
  }
  const src = sf as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(src)) {
    if (!(k in SEISMIC_FACETS)) {
      return { ok: false, error: `未知观察属性键: ${k}` };
    }
    if (v == null || v === '') continue;
    if (typeof v !== 'string' || !SEISMIC_FACETS[k].includes(v)) {
      return { ok: false, error: `${k} 取值不合法: ${String(v)}（合法: ${SEISMIC_FACETS[k].join('/')}）` };
    }
    out[k] = v;
  }
  if (requireAll) {
    const missing = SF_REQUIRED.filter((k) => !out[k]);
    if (missing.length) {
      return { ok: false, error: `请填写必填观察属性: ${missing.map((k) => SF_FACET_LABELS[k] ?? k).join('、')}` };
    }
  }
  return { ok: true, value: out };
}

/** 概要文本（标注列表/图例用）：如「高振幅·连续·平行」。 */
export function sfLabel(sf: Record<string, string> | null | undefined): string {
  if (!sf) return '';
  return SF_ORDER.map((k) => sf[k]).filter(Boolean).join('·');
}
