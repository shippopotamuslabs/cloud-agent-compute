export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function api<T>(path: string, opts?: RequestInit): Promise<T> {
  const res = await fetch(path, opts);
  if (!res.ok) {
    let msg = `${path} -> ${res.status}`;
    try {
      const errBody = (await res.json()) as { error?: unknown } | null;
      if (errBody && typeof errBody.error === "string" && errBody.error) {
        msg = errBody.error;
      }
    } catch {
      // ignore non-JSON error body
    }
    throw new ApiError(msg, res.status);
  }
  return (await res.json()) as T;
}

export async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    await navigator.clipboard.writeText(text);
    return true;
  }
  return false;
}
