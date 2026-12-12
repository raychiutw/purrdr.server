/// 最低中繼版本的比較(#100、ADR-0021):語意化版本,預發行版低於同版正式版,build metadata 不參與比較。

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

type ParsedVersion = { core: [number, number, number]; prerelease: string[] };

function parseVersion(value: string): ParsedVersion | null {
  const match = SEMVER.exec(value.trim());
  if (match === null) {
    return null;
  }
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] === undefined ? [] : match[4].split("."),
  };
}

function comparePrerelease(left: string[], right: string[]): number {
  if (left.length === 0 || right.length === 0) {
    return left.length === right.length ? 0 : left.length === 0 ? 1 : -1;
  }
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    const leftPart = left[index]!;
    const rightPart = right[index]!;
    const leftNumeric = /^\d+$/.test(leftPart);
    const rightNumeric = /^\d+$/.test(rightPart);
    if (leftNumeric && rightNumeric && Number(leftPart) !== Number(rightPart)) {
      return Number(leftPart) < Number(rightPart) ? -1 : 1;
    }
    if (leftNumeric !== rightNumeric) {
      return leftNumeric ? -1 : 1;
    }
    if (!leftNumeric && leftPart !== rightPart) {
      return leftPart < rightPart ? -1 : 1;
    }
  }
  return Math.sign(left.length - right.length);
}

/// 營運者設定的最低版本(`RELAY_MIN_VERSION`);沒設或不是合法版本回 null(不標註)。
export function minimumRelayVersion(env: Env): string | null {
  const configured = env.RELAY_MIN_VERSION?.trim();
  return configured !== undefined && parseVersion(configured) !== null ? configured : null;
}

/// 會員的中繼版本低於最低版本時為 true;沒有最低版本時為 false,會員版本不是合法版本視為需要更新。
export function relayUpdateRequired(env: Env, relayVersion: string): boolean {
  const minimum = minimumRelayVersion(env);
  if (minimum === null) {
    return false;
  }
  const current = parseVersion(relayVersion);
  if (current === null) {
    return true;
  }
  const required = parseVersion(minimum)!;
  for (let index = 0; index < 3; index += 1) {
    if (current.core[index] !== required.core[index]) {
      return current.core[index]! < required.core[index]!;
    }
  }
  return comparePrerelease(current.prerelease, required.prerelease) < 0;
}
