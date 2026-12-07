import { BASE_PATH } from "./base-path";

// Card #613 slice 2: where another server's Open goes: its own Admin page, at its own address (each server keeps its
// own web address, and /yosched stays fixed). Plain, so client components can import it without the directory.
export function otherServerOpenHref(address: string): string {
  return `${address}${BASE_PATH}/admin`;
}
