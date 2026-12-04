import { isAbsolute, join } from "node:path";

import { readEnvFile } from "./env-file.js";
import { resolvePaths } from "./paths.js";

const ORIGINS = new Set([
  "https://cloud.langfuse.com",
  "https://us.cloud.langfuse.com",
  "https://jp.cloud.langfuse.com",
  "https://hipaa.cloud.langfuse.com",
]);

type Environment = Readonly<Record<string, string | undefined>>;

function source(env: Environment, langfuseEnvDir?: string): Environment | undefined {
  // Até uma chave vazia indica configuração explícita. Misturar fontes poderia
  // encaminhar o segredo de um projeto para o destino configurado em outro.
  if (
    env.LANGFUSE_PUBLIC_KEY !== undefined ||
    env.LANGFUSE_SECRET_KEY !== undefined ||
    env.LANGFUSE_BASE_URL !== undefined ||
    env.LANGFUSE_HOST !== undefined
  )
    return env;

  try {
    // O CLI já resolveu a base. Um ambiente injetado sem diretório próprio
    // não deve consultar o home do processo nem o diretório de trabalho.
    const base = langfuseEnvDir ?? resolvePaths(env, "").base;
    if (!isAbsolute(base)) return undefined;
    return readEnvFile(join(base, ".langfuse.env"), { required: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("Langfuse OTLP: configuration read error");
    }
    return undefined;
  }
}

export function resolveLangfuseConfig(env: Environment, langfuseEnvDir?: string) {
  const values = source(env, langfuseEnvDir);
  if (!values) return undefined;
  const publicKey = values.LANGFUSE_PUBLIC_KEY?.trim();
  const secretKey = values.LANGFUSE_SECRET_KEY?.trim();
  const origin = (values.LANGFUSE_BASE_URL ?? values.LANGFUSE_HOST)?.trim().replace(/\/$/u, "");
  if (!publicKey || !secretKey || !origin) {
    console.warn("Langfuse OTLP: incomplete configuration");
    return undefined;
  }
  if (!ORIGINS.has(origin)) {
    console.warn("Langfuse OTLP: invalid cloud origin");
    return undefined;
  }
  return { publicKey, secretKey, origin };
}
