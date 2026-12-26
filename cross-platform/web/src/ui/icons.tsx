/** Hand-tuned 24×24 line icons (1.6 px strokes, round caps) drawn for Sumink. */
import { useId, type ReactNode, type SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function Icon({ size = 22, children, ...rest }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {children}
    </svg>
  );
}

export const PenIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M14.6 4.6l4.8 4.8L9.3 19.5l-5.6.8.8-5.6L14.6 4.6z" />
    <path d="M12.7 6.5l4.8 4.8" />
    <path d="M4.5 14.7l4.8 4.8" opacity="0.55" />
  </Icon>
);

export const EraserIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M8.6 19.5L3.9 14.8a1.6 1.6 0 010-2.3l8.6-8.6a1.6 1.6 0 012.3 0l5.3 5.3a1.6 1.6 0 010 2.3l-7.9 7.9" />
    <path d="M7.4 9l7.6 7.6" />
    <path d="M8.6 19.5h11" />
  </Icon>
);

export const LassoIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M7.6 16.3C4.9 15.2 3.3 13.3 3.3 11c0-3.9 3.9-6.9 8.7-6.9s8.7 3 8.7 6.9-3.9 6.9-8.7 6.9c-.9 0-1.8-.1-2.6-.3" strokeDasharray="2.2 2.4" />
    <path d="M9.6 15.7c-1.4.4-2.2 1.3-2 2.4.2 1.2 1.6 1.9 3 1.6" />
    <path d="M10.6 19.7c.3.9-.2 1.7-1.3 2" />
  </Icon>
);

export const MarqueeIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="3.8" y="5" width="16.4" height="14" rx="1.6" strokeDasharray="2.4 2.4" />
    <path d="M14.5 13.6l5.6 2.1-2.4 1 -1 2.4-2.2-5.5z" fill="currentColor" stroke="none" />
  </Icon>
);

export const InsertSpaceIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M3.5 12h17" />
    <path d="M12 3.5v5.3M9.6 6.4L12 8.8l2.4-2.4" />
    <path d="M12 20.5v-5.3M9.6 17.6L12 15.2l2.4 2.4" />
  </Icon>
);

export const UndoIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M8.5 6.2L4.4 10.3l4.1 4.1" />
    <path d="M4.6 10.3h9.6a5.4 5.4 0 010 10.8h-3" />
  </Icon>
);

export const RedoIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M15.5 6.2l4.1 4.1-4.1 4.1" />
    <path d="M19.4 10.3H9.8a5.4 5.4 0 000 10.8h3" />
  </Icon>
);

export const ImageIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2.4" />
    <circle cx="9" cy="9.6" r="1.6" />
    <path d="M20.3 15.2l-4.6-4.6-8.9 8.8" />
  </Icon>
);

export const MoreIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4.5 7h15M4.5 12h15M4.5 17h15" />
  </Icon>
);

export const ChevronDownIcon = (p: IconProps) => (
  <Icon size={12} strokeWidth={2} {...p}>
    <path d="M6 9.5l6 6 6-6" />
  </Icon>
);

export const PlusIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M12 5.5v13M5.5 12h13" />
  </Icon>
);

export const MinusIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M5.5 12h13" />
  </Icon>
);

export const FitIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4.5 9V5.8c0-.7.6-1.3 1.3-1.3H9M15 4.5h3.2c.7 0 1.3.6 1.3 1.3V9M19.5 15v3.2c0 .7-.6 1.3-1.3 1.3H15M9 19.5H5.8c-.7 0-1.3-.6-1.3-1.3V15" />
    <rect x="8.5" y="8.5" width="7" height="7" rx="1.2" />
  </Icon>
);

export const KeyboardIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="2.8" y="6" width="18.4" height="12" rx="2.2" />
    <path d="M6.5 9.6h.01M9.5 9.6h.01M12.5 9.6h.01M15.5 9.6h.01M17.6 9.6h.01M7.4 14.4h9.2" strokeWidth={2} />
  </Icon>
);

export const CheckIcon = (p: IconProps) => (
  <Icon strokeWidth={2} {...p}>
    <path d="M5.5 12.5l4.2 4.2 8.8-9.4" />
  </Icon>
);

/** 防误触: a palm crossed by a slash (touch blocked), with a clear gap cut around the slash so it never reads as a pan hand. */
export function PalmIcon(p: IconProps) {
  const mask = `palm-slash-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return (
    <Icon {...p}>
      <defs>
        <mask id={mask} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
          <rect width="24" height="24" fill="#fff" stroke="none" />
          <path d="M3 3l18 18" stroke="#000" strokeWidth={4.4} />
        </mask>
      </defs>
      <g mask={`url(#${mask})`}>
        <path d="M8.2 12.2V5.8a1.3 1.3 0 012.6 0v5.4M10.8 11.2V4.6a1.3 1.3 0 012.6 0v6.6M13.4 11.2V5.6a1.3 1.3 0 012.6 0v6.8" />
        <path d="M16 12.4V8.6a1.3 1.3 0 012.6 0v5.6a6.6 6.6 0 01-6.6 6.6h-.4a6 6 0 01-4.9-2.6l-2.8-4a1.4 1.4 0 012.1-1.8l2.2 2" />
      </g>
      <path d="M4.2 4.2l15.6 15.6" />
    </Icon>
  );
}

export const TrashIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4.5 7h15M9.5 7V5.3c0-.6.5-1 1-1h3c.6 0 1 .4 1 1V7M6.6 7l.9 12c.1.8.7 1.4 1.5 1.4h6c.8 0 1.4-.6 1.5-1.4l.9-12" />
    <path d="M10.3 11v5.6M13.7 11v5.6" />
  </Icon>
);

export const NewIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M13.5 3.8H7.3c-.9 0-1.6.7-1.6 1.6v13.2c0 .9.7 1.6 1.6 1.6h9.4c.9 0 1.6-.7 1.6-1.6V8.6l-4.8-4.8z" />
    <path d="M13.5 3.8v4.8h4.8M12 11.6v5M9.5 14.1h5" />
  </Icon>
);

export const OpenIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M3.8 18.4V6.6c0-.9.7-1.6 1.6-1.6h3.9l1.9 2.1h6.9c.9 0 1.6.7 1.6 1.6v1.2" />
    <path d="M3.8 18.4l2.7-7.1c.2-.6.8-1 1.5-1h12.3c.7 0 1.2.7 1 1.4l-2 6.1c-.2.6-.8 1-1.5 1H3.8z" />
  </Icon>
);

export const SaveIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M5.4 3.8h10.3l4.5 4.5v10.3c0 .9-.7 1.6-1.6 1.6H5.4c-.9 0-1.6-.7-1.6-1.6V5.4c0-.9.7-1.6 1.6-1.6z" />
    <path d="M7.8 3.8v4.6h7V3.8M7.6 20.2v-6.1h8.8v6.1" />
  </Icon>
);

export const ExportIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M12 14.6V3.8M8 7.6l4-4 4 4" />
    <path d="M5.2 11.6v7c0 .9.7 1.6 1.6 1.6h10.4c.9 0 1.6-.7 1.6-1.6v-7" />
  </Icon>
);

export const GridIcon = (p: IconProps) => (
  <Icon strokeWidth={2.4} {...p}>
    <path d="M6 6h.01M12 6h.01M18 6h.01M6 12h.01M12 12h.01M18 12h.01M6 18h.01M12 18h.01M18 18h.01" />
  </Icon>
);

export const BlocksIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="3.5" y="3.8" width="10.5" height="6.4" rx="1.3" />
    <rect x="3.5" y="13.4" width="7" height="6.8" rx="1.3" strokeDasharray="2 2" />
    <rect x="13.6" y="13.4" width="6.9" height="6.8" rx="1.3" />
    <path d="M17.2 3.8h3.3v6.4h-3.3" />
  </Icon>
);

export const SparkIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M12 3.6l1.7 4.8c.3.8.9 1.4 1.7 1.7l4.8 1.7-4.8 1.7c-.8.3-1.4.9-1.7 1.7L12 20l-1.7-4.8c-.3-.8-.9-1.4-1.7-1.7L3.8 11.8l4.8-1.7c.8-.3 1.4-.9 1.7-1.7L12 3.6z" />
  </Icon>
);

export const AiIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M10 3.8l1.4 3.9c.3.7.8 1.2 1.5 1.5l3.9 1.4-3.9 1.4c-.7.3-1.2.8-1.5 1.5L10 17.4l-1.4-3.9c-.3-.7-.8-1.2-1.5-1.5L3.2 10.6l3.9-1.4c.7-.3 1.2-.8 1.5-1.5L10 3.8z" />
    <path d="M18 14.2l.6 1.6c.1.3.3.5.6.6l1.6.6-1.6.6c-.3.1-.5.3-.6.6l-.6 1.6-.6-1.6c-.1-.3-.3-.5-.6-.6l-1.6-.6 1.6-.6c.3-.1.5-.3.6-.6l.6-1.6z" />
  </Icon>
);

/** 自动检查: a page with a check mark; `state` adds a status badge. */
export const AutoCheckIcon = ({ state = 'off', ...p }: IconProps & { state?: 'off' | 'on' | 'busy' | 'error' }) => (
  <Icon {...p}>
    <path d="M6.5 3.8h8l3.5 3.5v6.2" />
    <path d="M14.5 3.8v3.5H18" />
    <path d="M6.5 3.8a1.5 1.5 0 0 0-1.5 1.5v13.4a1.5 1.5 0 0 0 1.5 1.5h6" />
    {state === 'off' && <path d="M8.3 12.6l2 2 3.6-3.9" opacity="0.5" />}
    {state === 'on' && <path d="M8.3 12.6l2 2 3.6-3.9" />}
    {state === 'busy' && (
      <g>
        <circle cx="17.6" cy="17.6" r="3.4" strokeDasharray="12 6" />
        <path d="M8.3 12.6l2 2 3.6-3.9" opacity="0.6" />
      </g>
    )}
    {state === 'error' && (
      <g>
        <circle cx="17.6" cy="17.6" r="3.6" fill="currentColor" stroke="none" />
        <path d="M17.6 15.7v2.2M17.6 19.4v.1" stroke="#fff" strokeWidth={1.7} />
        <path d="M8.3 12.6l2 2 3.6-3.9" opacity="0.6" />
      </g>
    )}
  </Icon>
);

export const FormulaIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M16.5 5H7.5l5 7-5 7h9" />
    <path d="M3.5 3.5h3M3.5 3.5v3M20.5 3.5h-3M20.5 3.5v3M3.5 20.5h3M3.5 20.5v-3M20.5 20.5h-3M20.5 20.5v-3" opacity="0.55" />
  </Icon>
);

export const DocumentIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M7 3.8h7l4 4v11.4a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4.8a1 1 0 0 1 1-1z" />
    <path d="M14 3.8v4h4" />
    <path d="M9 12h6M9 15h6M9 18h3.5" />
  </Icon>
);

export const SettingsIcon = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="12" cy="12" r="3" />
    <path d="M12 2.8v2.4M12 18.8v2.4M2.8 12h2.4M18.8 12h2.4M5.5 5.5l1.7 1.7M16.8 16.8l1.7 1.7M5.5 18.5l1.7-1.7M16.8 7.2l1.7-1.7" />
  </Icon>
);

export const StorageIcon = (p: IconProps) => (
  <Icon {...p}>
    <ellipse cx="12" cy="6.2" rx="7.4" ry="2.8" />
    <path d="M4.6 6.2v11.6c0 1.55 3.3 2.8 7.4 2.8s7.4-1.25 7.4-2.8V6.2" />
    <path d="M4.6 12c0 1.55 3.3 2.8 7.4 2.8s7.4-1.25 7.4-2.8" />
  </Icon>
);

export const InfoIcon = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="12" cy="12" r="8.6" />
    <path d="M12 11.2v5M12 7.9v.1" />
  </Icon>
);

export const PdfIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M7 3.8h7l4 4v11.4a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4.8a1 1 0 0 1 1-1z" />
    <path d="M14 3.8v4h4" />
    <path d="M9 15.5c1.6-3.4 2.6-6 2-6.4-.8-.5-.6 2.9 1.7 4.9 1.6 1.4 3 1.2 2.9.6-.1-.7-2.5-.6-4.9.3-1.6.6-2.6 1.6-1.7 1.6" strokeWidth={1.3} />
  </Icon>
);

export const CopyIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="8.5" y="8.5" width="11" height="11" rx="2" />
    <path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5" />
  </Icon>
);

export const DownloadIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M12 4v11M7.5 10.5L12 15l4.5-4.5" />
    <path d="M5 19.5h14" />
  </Icon>
);

export const RefreshIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" />
    <path d="M19.5 4.5v4h-4" />
  </Icon>
);

export const EyeIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2.8 12s3.3-6.2 9.2-6.2 9.2 6.2 9.2 6.2-3.3 6.2-9.2 6.2S2.8 12 2.8 12z" />
    <circle cx="12" cy="12" r="2.8" />
  </Icon>
);

export const EyeOffIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M9.9 6.1c.7-.2 1.4-.3 2.1-.3 5.9 0 9.2 6.2 9.2 6.2a17 17 0 0 1-2.5 3.3M6.4 7.6C4.1 9.3 2.8 12 2.8 12s3.3 6.2 9.2 6.2c1.6 0 3-.4 4.2-1.1" />
    <path d="M9.9 10a2.8 2.8 0 0 0 4 4" />
    <path d="M4 4l16 16" />
  </Icon>
);

export const WarningIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M10.6 4.6a1.6 1.6 0 0 1 2.8 0l7.4 13a1.6 1.6 0 0 1-1.4 2.4H4.6a1.6 1.6 0 0 1-1.4-2.4l7.4-13z" />
    <path d="M12 9.5v4.2M12 16.8v.1" />
  </Icon>
);

export const ServerIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="4" y="4.5" width="16" height="6" rx="1.6" />
    <rect x="4" y="13.5" width="16" height="6" rx="1.6" />
    <path d="M7.5 7.5h.1M7.5 16.5h.1" strokeWidth={2.2} />
  </Icon>
);

export const ModulesIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="4" y="4" width="7" height="7" rx="1.6" />
    <rect x="13" y="4" width="7" height="7" rx="1.6" />
    <rect x="4" y="13" width="7" height="7" rx="1.6" />
    <rect x="13" y="13" width="7" height="7" rx="1.6" />
  </Icon>
);

export const CloseIcon = (p: IconProps) => (
  <Icon strokeWidth={1.9} {...p}>
    <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />
  </Icon>
);

export const ColorWheelIcon = (p: IconProps) => (
  <svg width={p.size ?? 22} height={p.size ?? 22} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id="ink-wheel-a" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stopColor="#ff4d4d" />
        <stop offset="0.33" stopColor="#ffd23f" />
        <stop offset="0.66" stopColor="#3ddc84" />
        <stop offset="1" stopColor="#4d7cff" />
      </linearGradient>
    </defs>
    <circle cx="12" cy="12" r="9.5" fill="url(#ink-wheel-a)" />
    <circle cx="12" cy="12" r="4.2" fill="#fff" />
    <path d="M12 9.8v4.4M9.8 12h4.4" stroke="#3a3a3c" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
);

export const AppMark = ({ size = 26 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
    <rect width="64" height="64" rx="15" fill="#fff" />
    <rect x="0.75" y="0.75" width="62.5" height="62.5" rx="14.25" fill="none" stroke="#d9d8d2" strokeWidth="1.5" />
    <path d="M14 41c5-8 10-15 15-15 4 0 1 12 5 12 4 0 8-16 13-16 3 0 3 6 2 10" fill="none" stroke="#1D4ED8" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M15 49c12-1.4 23-1.6 34-.8" fill="none" stroke="#C81E1E" strokeWidth="2.5" strokeLinecap="round" />
  </svg>
);

// MARK: - 局部提问 / 便签 / 参考资料

export const FolderIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M3.8 7.2a1.4 1.4 0 0 1 1.4-1.4h4.2l1.8 2h7.6a1.4 1.4 0 0 1 1.4 1.4v8.4a1.4 1.4 0 0 1-1.4 1.4H5.2a1.4 1.4 0 0 1-1.4-1.4V7.2z" />
  </Icon>
);

export const FileTextIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M7 3.8h7l4 4v11.4a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4.8a1 1 0 0 1 1-1z" />
    <path d="M14 3.8v4h4M9 12h6M9 15.5h6" />
  </Icon>
);

/** Split view with a side panel (参考面板). */
export const PanelIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="3.8" y="4.8" width="16.4" height="14.4" rx="2" />
    <path d="M9.5 4.8v14.4M5.8 8.5h1.8M5.8 11.5h1.8" />
  </Icon>
);

export const SwapIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4.5 9h14M15 5.5L18.5 9 15 12.5" />
    <path d="M19.5 15h-14M9 11.5L5.5 15 9 18.5" />
  </Icon>
);

export const ChevronLeftIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M14.5 6l-6 6 6 6" />
  </Icon>
);

export const ChevronRightIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M9.5 6l6 6-6 6" />
  </Icon>
);

export const SearchIcon = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="10.8" cy="10.8" r="6" />
    <path d="M15.2 15.2l4.6 4.6" />
  </Icon>
);

export const ListIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M9 7h11M9 12h11M9 17h11" />
    <path d="M4.5 7h.01M4.5 12h.01M4.5 17h.01" strokeWidth={2.4} />
  </Icon>
);

export const CropIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M7 3.5V17h13.5" />
    <path d="M3.5 7H17v13.5" />
  </Icon>
);

export const SendIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M12 19V5.5M6.5 11L12 5.5 17.5 11" />
  </Icon>
);

export const PinIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M9.2 3.8h5.6l-.9 5.4 3.3 3.2v1.4H6.8v-1.4l3.3-3.2-.9-5.4z" />
    <path d="M12 13.8v6.4" />
  </Icon>
);

export const HistoryIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3" />
    <path d="M4.5 4.5v3.8h3.8M12 8v4.3l2.8 1.7" />
  </Icon>
);

export const LocateIcon = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="12" cy="12" r="5.5" />
    <path d="M12 3v3M12 18v3M3 12h3M18 12h3" />
  </Icon>
);

export const AskIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M5.5 5.5h13a1.5 1.5 0 0 1 1.5 1.5v8a1.5 1.5 0 0 1-1.5 1.5H11l-4 3.2V16.5H5.5A1.5 1.5 0 0 1 4 15V7a1.5 1.5 0 0 1 1.5-1.5z" />
    <path d="M10.2 9.6a1.9 1.9 0 1 1 2.6 1.8c-.5.2-.8.6-.8 1.1v.3M12 14.4h.01" />
  </Icon>
);
