import { useMemo } from "react";
import qrcode from "qrcode-generator";

const QUIET_ZONE_MODULES = 4;
const AUTOMATIC_TYPE_NUMBER = 0;

/**
 * Black modules on a white tile whatever the theme: phone cameras read dark-on-light, and a
 * themed (inverted or tinted) code is the usual reason a scan fails.
 */
export function QrCode({ value, label, className }: { value: string; label: string; className?: string }) {
  const { size, path } = useMemo(() => {
    const code = qrcode(AUTOMATIC_TYPE_NUMBER, "M");
    code.addData(value);
    code.make();
    const count = code.getModuleCount();
    let d = "";
    for (let row = 0; row < count; row++) {
      for (let column = 0; column < count; column++) {
        if (code.isDark(row, column)) d += `M${column + QUIET_ZONE_MODULES} ${row + QUIET_ZONE_MODULES}h1v1h-1z`;
      }
    }
    return { size: count + QUIET_ZONE_MODULES * 2, path: d };
  }, [value]);
  return (
    <svg role="img" aria-label={label} viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" className={className}>
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}
