import { InfoBlock } from "./InfoBlock.jsx";
import { KeyValue, Skeleton, Unavailable } from "./KeyValue.jsx";
import { RoleChip } from "./RoleChip.jsx";

const NBSP = String.fromCodePoint(0x00a0);
// The registration ID is a decimal string (it can exceed 2^53): group it as text, never as a Number.
const group = id => id.replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);

/**
 * "Conta" block (handoff 7.2): registration ID (tabular figures, hard-space thousands) and role chip. `state.account` is
 * `{ id: string | null, role }` or `null`. Loading: skeletons. Error or missing account: "—". Unknown role: "Jogador".
 */
export function AccountBlock({ state, index = 2 }) {
  const loading = state.load === "loading";
  const account = state.account;
  const missing = state.load === "error" || (!loading && account === null);

  let id;
  let role;
  if (loading) {
    id = <Skeleton size="s" />;
    role = <Skeleton size="m" />;
  } else if (missing) {
    id = <Unavailable />;
    role = <Unavailable />;
  } else {
    id = account.id === null ? <Unavailable /> : <span className="menu-value">{group(account.id)}</span>;
    role = <RoleChip role={account.role} />;
  }
  return (
    <InfoBlock id="menu-b-acc" title="Conta" index={index} busy={loading}>
      <KeyValue rows={[
        { key: "id", label: "ID de registo", value: id },
        { key: "role", label: "Função", value: role },
      ]} />
    </InfoBlock>
  );
}
