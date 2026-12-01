import { getRequestUrl } from "@tanstack/react-start/server";
import { serverUrlOf } from "#/lib/server-url";
import { publicUrl } from "./env";

/** The server's URL for the upload and token-check hints: the public URL when set, else the request origin. */
export const serverUrl = (): string => serverUrlOf(publicUrl(), getRequestUrl().origin);
