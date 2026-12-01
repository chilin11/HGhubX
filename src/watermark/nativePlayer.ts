import { invoke } from "@tauri-apps/api/core";

/** Starts an isolated, silent native Activity. It accepts no source URL or upstream media. */
export const openNativeOwnedPlayer = () => invoke<void>("plugin:hgvideo|open_owned");
