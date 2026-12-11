import type { ThemeConfig } from 'antd'

const FONT_UI = '-apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", "PingFang SC", '
  + '"Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", sans-serif'
const FONT_MONO = 'ui-monospace, "SF Mono", "Cascadia Mono", Consolas, "Liberation Mono", Menlo, monospace'

/** Modern + Harbour palette from the phase-two design specification. */
export const theme: ThemeConfig = {
  token: {
    colorBgLayout: '#f4f6f9',
    colorBgContainer: '#ffffff',
    colorBgElevated: '#ffffff',
    colorFillSecondary: '#eef1f5',
    colorFillTertiary: '#f2f4f7',
    colorPrimary: '#1d5fd1',
    colorLink: '#1d5fd1',
    colorPrimaryHover: '#174fb0',
    colorPrimaryActive: '#134091',
    colorPrimaryBg: '#e7effc',
    colorText: '#121a26',
    colorTextSecondary: '#4a5261',
    colorTextTertiary: '#5d6676',
    colorBorder: '#dde1e7',
    colorBorderSecondary: '#e8ebef',
    colorSplit: '#e8ebef',
    colorSuccess: '#17733f',
    colorWarning: '#9a5a00',
    colorError: '#c0322b',
    colorInfo: '#1f63b8',
    // Ant Design derives muddy tints from seeds this dark, so the soft surfaces are explicit.
    colorSuccessBg: '#e8f5ed',
    colorSuccessBorder: '#b5dcc4',
    colorWarningBg: '#fdf4e3',
    colorWarningBorder: '#ebd2a0',
    colorErrorBg: '#fdeeed',
    colorErrorBorder: '#f0c2bf',
    colorInfoBg: '#e9f1fb',
    colorInfoBorder: '#bcd4f0',
    borderRadiusLG: 10,
    borderRadius: 6,
    borderRadiusSM: 4,
    controlHeight: 32,
    controlHeightLG: 38,
    controlHeightSM: 28,
    fontSize: 14,
    fontFamily: FONT_UI,
    fontFamilyCode: FONT_MONO,
  },
  components: {
    Table: {
      headerBg: '#f8f9fb',
      headerColor: '#4a5261',
      headerSplitColor: 'transparent',
      headerBorderRadius: 0,
      rowHoverBg: '#f8f9fb',
      rowSelectedBg: '#e7effc',
      rowSelectedHoverBg: '#dde8fb',
      cellPaddingBlock: 5,
      cellPaddingInline: 12,
    },
    Drawer: { paddingLG: 20 },
    Segmented: { trackBg: '#eef1f5' },
  },
}
