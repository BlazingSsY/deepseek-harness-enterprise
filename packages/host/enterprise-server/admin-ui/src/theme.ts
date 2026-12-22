import type { ThemeConfig } from 'antd'

/**
 * "Enterprise Clean Style" tokens shared with the portal homepage
 * (`.agent-local/portal-design/app/portal.css`). Fonts are the portal's offline static
 * WOFF2 faces, declared in styles.css from `/portal-assets/fonts/`.
 */
const FONT_UI = "'Inter', 'Portal Sans SC', ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, \"Segoe UI\", Roboto, sans-serif"
const FONT_MONO = "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, 'Portal Sans SC', monospace"

const CORPORATE_BLUE = '#1e40af'
const CORPORATE_BLUE_HOVER = '#1e3a8a'
const ACTION_BLUE = '#3b82f6'
const INK = '#0f172a'
const SLATE = '#64748b'
const BORDER = '#e5e7eb'
const INPUT_BORDER = '#d1d5db'
const MIST = '#f8fafc'
const BLUE_TINT = '#eff6ff'

export const theme: ThemeConfig = {
  token: {
    colorBgLayout: MIST,
    colorBgContainer: '#ffffff',
    colorBgElevated: '#ffffff',
    colorFillSecondary: '#f1f5f9',
    colorFillTertiary: MIST,
    colorPrimary: CORPORATE_BLUE,
    colorLink: CORPORATE_BLUE,
    colorLinkHover: CORPORATE_BLUE_HOVER,
    colorLinkActive: CORPORATE_BLUE_HOVER,
    colorPrimaryHover: CORPORATE_BLUE_HOVER,
    colorPrimaryActive: CORPORATE_BLUE_HOVER,
    colorPrimaryBg: BLUE_TINT,
    colorPrimaryBgHover: '#dbeafe',
    colorPrimaryBorder: '#bfdbfe',
    colorText: INK,
    colorTextHeading: INK,
    colorTextSecondary: SLATE,
    colorTextTertiary: SLATE,
    colorTextDescription: SLATE,
    colorTextPlaceholder: '#94a3b8',
    colorBorder: INPUT_BORDER,
    colorBorderSecondary: BORDER,
    colorSplit: BORDER,
    colorSuccess: '#047857',
    colorWarning: '#b45309',
    colorError: '#dc2626',
    colorInfo: CORPORATE_BLUE,
    colorSuccessBg: '#ecfdf5',
    colorSuccessBorder: '#a7f3d0',
    colorWarningBg: '#fffbeb',
    colorWarningBorder: '#fde68a',
    colorErrorBg: '#fef2f2',
    colorErrorBorder: '#fecaca',
    colorInfoBg: BLUE_TINT,
    colorInfoBorder: '#bfdbfe',
    controlOutline: 'rgba(59, 130, 246, 0.25)',
    borderRadiusLG: 12,
    borderRadius: 8,
    borderRadiusSM: 6,
    borderRadiusXS: 4,
    controlHeight: 36,
    controlHeightLG: 40,
    controlHeightSM: 28,
    fontSize: 14,
    fontFamily: FONT_UI,
    fontFamilyCode: FONT_MONO,
    boxShadow: '0 4px 12px rgba(15, 23, 42, 0.08)',
    boxShadowSecondary: '0 4px 12px rgba(15, 23, 42, 0.08)',
    boxShadowTertiary: '0 1px 2px rgba(15, 23, 42, 0.06)',
    motionDurationFast: '0.1s',
    motionDurationMid: '0.15s',
    motionDurationSlow: '0.2s',
    motionEaseInOut: 'ease-out',
    motionEaseOut: 'ease-out',
    wireframe: false,
  },
  components: {
    Button: {
      primaryShadow: '0 1px 2px rgba(15, 23, 42, 0.06)',
      defaultShadow: 'none',
      dangerShadow: 'none',
      fontWeight: 500,
      paddingInline: 16,
      defaultBorderColor: INPUT_BORDER,
      defaultColor: INK,
      defaultHoverBorderColor: CORPORATE_BLUE,
      defaultHoverColor: CORPORATE_BLUE,
      defaultHoverBg: MIST,
    },
    Input: { activeBorderColor: CORPORATE_BLUE, hoverBorderColor: '#94a3b8', activeShadow: '0 0 0 2px #f8fafc, 0 0 0 4px #3b82f6', paddingInline: 12 },
    InputNumber: { activeBorderColor: CORPORATE_BLUE, hoverBorderColor: '#94a3b8', activeShadow: '0 0 0 2px #f8fafc, 0 0 0 4px #3b82f6', paddingInline: 12 },
    Select: { activeBorderColor: CORPORATE_BLUE, hoverBorderColor: '#94a3b8', activeOutlineColor: 'rgba(59, 130, 246, 0.25)', optionSelectedBg: BLUE_TINT, optionSelectedColor: CORPORATE_BLUE },
    DatePicker: { activeBorderColor: CORPORATE_BLUE, hoverBorderColor: '#94a3b8', activeShadow: '0 0 0 2px #f8fafc, 0 0 0 4px #3b82f6' },
    Table: {
      headerBg: MIST,
      headerColor: SLATE,
      headerSplitColor: 'transparent',
      headerBorderRadius: 0,
      borderColor: BORDER,
      rowHoverBg: MIST,
      rowSelectedBg: BLUE_TINT,
      rowSelectedHoverBg: '#dbeafe',
      cellPaddingBlock: 8,
      cellPaddingInline: 16,
    },
    Tabs: { inkBarColor: ACTION_BLUE, itemColor: SLATE, itemHoverColor: INK, itemSelectedColor: CORPORATE_BLUE, titleFontSize: 14 },
    Drawer: { paddingLG: 24 },
    Modal: { titleFontSize: 18 },
    Segmented: { trackBg: '#f1f5f9', itemSelectedColor: CORPORATE_BLUE },
    Tag: { defaultBg: '#ffffff', defaultColor: SLATE },
    Alert: { withDescriptionPadding: '16px 20px' },
    Tree: { nodeSelectedBg: BLUE_TINT, nodeHoverBg: MIST },
    Menu: { itemSelectedBg: BLUE_TINT, itemSelectedColor: CORPORATE_BLUE },
    Switch: { colorPrimary: CORPORATE_BLUE, colorPrimaryHover: CORPORATE_BLUE_HOVER },
    Checkbox: { colorPrimary: CORPORATE_BLUE, colorPrimaryHover: CORPORATE_BLUE_HOVER },
  },
}
