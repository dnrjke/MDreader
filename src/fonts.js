const SAMPLE = 'Aa, 가나다'

export const FONT_PRESETS = [
  {
    id: 'pretendard',
    label: 'Pretendard',
    note: 'noteScreen',
    family: 'Pretendard, "Pretendard Variable", sans-serif',
    size: '16px',
    leading: '1.7',
    load: null,
  },
  {
    id: 'gowun-dodum',
    label: '고운돋움',
    note: 'noteSoft',
    family: '"Gowun Dodum", Pretendard, sans-serif',
    size: '17px',
    leading: '1.8',
    load: () => Promise.all([
      import('@fontsource/gowun-dodum/korean-400.css'),
      import('@fontsource/gowun-dodum/latin-400.css'),
    ]),
  },
  {
    id: 'gowun-batang',
    label: '고운바탕',
    note: 'noteLong',
    family: '"Gowun Batang", Pretendard, serif',
    size: '18px',
    leading: '1.85',
    load: () => Promise.all([
      import('@fontsource/gowun-batang/korean-400.css'),
      import('@fontsource/gowun-batang/korean-700.css'),
      import('@fontsource/gowun-batang/latin-400.css'),
      import('@fontsource/gowun-batang/latin-700.css'),
    ]),
  },
  {
    id: 'segoe',
    label: 'Segoe UI Variable',
    note: 'noteSegoe',
    family: '"Segoe UI Variable", "Segoe UI", sans-serif',
    size: '16px',
    leading: '1.6',
    load: null,
  },
  {
    id: 'cascadia',
    label: 'Cascadia Mono',
    note: 'noteMono',
    family: '"Cascadia Mono", "Cascadia Code", Consolas, ui-monospace, monospace',
    size: '15px',
    leading: '1.65',
    load: null,
  },
  {
    id: 'plex',
    label: 'IBM Plex Sans KR',
    note: 'noteClear',
    family: '"IBM Plex Sans KR", Pretendard, sans-serif',
    size: '16.5px',
    leading: '1.75',
    load: () => Promise.all([
      import('@fontsource/ibm-plex-sans-kr/korean-400.css'),
      import('@fontsource/ibm-plex-sans-kr/korean-700.css'),
      import('@fontsource/ibm-plex-sans-kr/latin-400.css'),
      import('@fontsource/ibm-plex-sans-kr/latin-700.css'),
    ]),
  },
]

export function presetById(id) {
  return FONT_PRESETS.find((preset) => preset.id === id) || FONT_PRESETS[0]
}

export function fontSample() {
  return SAMPLE
}
