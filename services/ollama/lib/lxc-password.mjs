/** Compatibility re-export. The implementation lives in the Proxmox package. */
export {
  PLAINTEXT_SECRET_IS_ERROR,
  classifyVaultReadError,
  defaultLxcRootPasswordVaultKey,
  lxcRootPasswordVaultKey,
  readVaultSecret,
  resolveLxcRootPassword,
  warnPlaintextSecret,
} from "../../../infrastructure/proxmox/lib/lxc-root-password.mjs";
