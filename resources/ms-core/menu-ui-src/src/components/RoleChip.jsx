import { InfoIcon } from "../icons/InfoIcons.jsx";
import { roleInfo } from "../lib/role.mjs";
import "./info.css";

/** Account role: icon shape + word (colour only reinforces). An unknown role is shown as "Jogador" (handoff 12.8). */
export function RoleChip({ role }) {
  const info = roleInfo(role);
  return (
    <span className="menu-role" data-role={info.id}>
      <InfoIcon name={info.icon} />
      {info.label}
    </span>
  );
}
