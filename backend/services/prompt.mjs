import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { MODEL_PROMPT_FILE } from "../config.mjs";
import { httpError } from "../http.mjs";

const MAX_PROMPT_LENGTH = 16000;

/**
 * 读取管理员保存的模型测试提示词（尚未保存过返回空字符串）
 */
export async function get() {
  try {
    const content = await readFile(MODEL_PROMPT_FILE, "utf8");
    return { prompt: content };
  } catch (error) {
    if (error.code === "ENOENT") {
      return { prompt: "" };
    }
    throw error;
  }
}

/**
 * 校验并持久化模型测试提示词到服务端文件
 */
export async function save(content) {
  const text = typeof content === "string" ? content.trim() : "";
  if (!text) {
    throw httpError(400, "请输入模型提示词");
  }
  if (text.length > MAX_PROMPT_LENGTH) {
    throw httpError(400, `模型提示词长度不能超过 ${MAX_PROMPT_LENGTH} 个字符`);
  }

  await mkdir(path.dirname(MODEL_PROMPT_FILE), { recursive: true });
  await writeFile(MODEL_PROMPT_FILE, text, "utf8");
  return { prompt: text };
}
