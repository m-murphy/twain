/**
 * An in-memory user folder as `showDirectoryPicker` returns it: a `FileSystemDirectoryHandle` with
 * `values()`, `getFile()` and the read-permission methods, whose answers the test sets.
 */

export interface MemoryFolder {
  handle: FileSystemDirectoryHandle;
  /** The live `File`s by path inside the folder (slash-separated, without the folder's name). */
  files: Map<string, File>;
  /** What `queryPermission` answers; `requestPermission` answers `onRequest` and remembers it. */
  permission: PermissionState;
  onRequest: PermissionState;
  requests: number;
  /** Makes the next `values()` throw, like a folder that was moved or deleted. */
  gone: boolean;
}

/** Builds a folder named `name` holding `contents` (path -> File). */
export function memoryFolder(name: string, contents: Record<string, File>): MemoryFolder {
  const state: MemoryFolder = {
    handle: undefined as unknown as FileSystemDirectoryHandle,
    files: new Map(Object.entries(contents)),
    permission: "prompt",
    onRequest: "granted",
    requests: 0,
    gone: false,
  };

  const dir = (dirName: string, prefix: string): FileSystemDirectoryHandle => {
    const children = () => {
      const names = new Map<string, "file" | "directory">();
      for (const path of state.files.keys()) {
        if (!path.startsWith(prefix)) continue;
        const [head, ...rest] = path.slice(prefix.length).split("/");
        names.set(head!, rest.length > 0 ? "directory" : "file");
      }
      return [...names].map(([n, kind]) =>
        kind === "directory" ? dir(n, `${prefix}${n}/`) : file(n, `${prefix}${n}`)
      );
    };
    return {
      kind: "directory",
      name: dirName,
      async *values() {
        if (state.gone) throw new DOMException("The folder is gone", "NotFoundError");
        yield* children();
      },
      async queryPermission() {
        return state.permission;
      },
      async requestPermission() {
        state.requests++;
        state.permission = state.onRequest;
        return state.permission;
      },
    } as unknown as FileSystemDirectoryHandle;
  };

  const file = (fileName: string, path: string): FileSystemFileHandle =>
    ({
      kind: "file",
      name: fileName,
      async getFile() {
        const f = state.files.get(path);
        if (!f) throw new DOMException(`${path} not found`, "NotFoundError");
        return f;
      },
    }) as unknown as FileSystemFileHandle;

  state.handle = dir(name, "");
  return state;
}
