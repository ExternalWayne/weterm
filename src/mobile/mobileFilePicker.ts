import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { fileUriToPath } from "../platform";

// tauri-plugin-dialog keeps a single iOS document-picker callback. A second
// invoke while one is open replaces the first callback and leaves its Promise
// pending, so every mobile picker call must share this in-flight guard.
let pickerOpen = false;

export async function openMobileFilePicker(
  title: string,
  multiple: boolean,
): Promise<string[]> {
  if (pickerOpen) {
    throw new Error("A file picker is already open");
  }
  pickerOpen = true;
  try {
    const result = await open({ multiple, title });
    return (Array.isArray(result) ? result : result ? [result] : [])
      .filter((item): item is string => typeof item === "string" && item.length > 0)
      .map(fileUriToPath);
  } finally {
    pickerOpen = false;
  }
}

export async function pickMobileUploadFolder(): Promise<string | null> {
  if (pickerOpen) {
    throw new Error("A file picker is already open");
  }
  pickerOpen = true;
  try {
    return await invoke<string | null>("pick_upload_folder");
  } finally {
    pickerOpen = false;
  }
}
