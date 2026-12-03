import { App, FileSystemAdapter, FileView, TFile, TFolder } from 'obsidian';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { hash, MAX_BYTES, MAX_FILES, NodeKind, pathKey, validatePath } from '../../shared/protocol';
import { ApplyRequest, LocalVault } from './engine';
import { DiskState } from './disk-state';
import { isExcluded } from '../../shared/exclusions';

/** The slice of Obsidian's Editor that a remote write needs. */
type EditorLike = {
  getValue(): string;
  replaceRange(replacement: string, from: { line: number; ch: number }, to?: { line: number; ch: number }): void;
};

function offset(text: string, index: number): { line: number; ch: number } {
  const before = text.slice(0, index);
  return { line: before.split('\n').length - 1, ch: index - before.lastIndexOf('\n') - 1 };
}

export class ObsidianVault implements LocalVault {
  applying = false;
  readonly root: string;
  readonly protectedDirectories = new Set<string>();
  constructor(readonly app: App, readonly disk: DiskState) {
    if (!(app.vault.adapter instanceof FileSystemAdapter)) throw new Error('仅支持桌面文件系统笔记库');
    this.root = realpathSync(app.vault.adapter.getBasePath());
  }
  private safe(path: string): void {
    validatePath(path);
    const target = resolve(this.root, path), rel = relative(this.root, target);
    if (!rel || rel.startsWith('..' + sep) || rel === '..' || resolve(this.root, rel) !== target) throw new Error('路径越出笔记库');
    let current = this.root;
    for (const part of path.split('/')) {
      current = join(current, part);
      if (existsSync(current) && lstatSync(current).isSymbolicLink()) throw new Error(`不支持符号链接：${path}`);
    }
  }
  kind(path: string): NodeKind {
    this.safe(path);
    return existsSync(join(this.root, path)) && lstatSync(join(this.root, path)).isDirectory() ? 'directory' : 'file';
  }
  async scan(accept?: (path: string) => boolean): Promise<Map<string, Buffer>> {
    this.protectedDirectories.clear();
    const result = new Map<string, Buffer>(), keys = new Set<string>(); let total = 0;
    const protectParents = (path: string) => {
      const parts = path.split('/'); parts.pop();
      while (parts.length) { this.protectedDirectories.add(parts.join('/')); parts.pop(); }
    };
    const walk = async (parent: string): Promise<void> => {
      for (const entry of readdirSync(join(this.root, parent), {withFileTypes: true})) {
        const path = parent ? parent + '/' + entry.name : entry.name;
        if (isExcluded(path, [], this.app.vault.configDir) || (accept && !accept(path))) { protectParents(path); continue; }
        // The walk already resolves every component, so the per-component symlink
        // probe in `safe()` would cost thousands of extra stats per scan.
        validatePath(path);
        if (entry.isSymbolicLink()) throw new Error(`不支持符号链接：${path}`);
        if (keys.has(pathKey(path))) throw new Error(`路径大小写冲突：${path}`);
        keys.add(pathKey(path));
        if (keys.size > MAX_FILES) throw new Error('文件和文件夹合计不能超过 10000 项');
        if (entry.isDirectory()) { result.set(path, Buffer.alloc(0)); await walk(path); }
        else if (entry.isFile()) {
          const full = join(this.root, path), stat = lstatSync(full);
          if (stat.size > MAX_BYTES) throw new Error(`文件超过 5 MiB，覆盖已停止：${path}`);
          // Reading through the vault API costs ~3 ms per file, which turned a
          // 250-note scan into most of a second. The scan wants the bytes that are
          // on disk, which is exactly what a plain read gives.
          let data: Buffer;
          try { data = readFileSync(full); } catch { throw new Error(`扫描期间文件发生变化：${path}`); }
          if (data.length !== stat.size) throw new Error(`扫描期间文件发生变化：${path}`);
          total += data.length;
          if (total > 128 * 1024 * 1024) throw new Error('单个笔记库同步内容合计不能超过 128 MiB');
          result.set(path, data);
        } else throw new Error(`不支持的文件类型：${path}`);
      }
    };
    await walk('');
    for (const path of this.protectedDirectories) result.delete(path);
    return result;
  }
  async read(path: string): Promise<Buffer | null> {
    this.safe(path);
    if (!existsSync(join(this.root, path))) return null;
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFolder && this.kind(path) === 'directory') return Buffer.alloc(0);
    if (file instanceof TFile && this.kind(path) === 'file') return Buffer.from(await this.app.vault.readBinary(file));
    throw new Error(`路径已变化或尚未被 Obsidian 识别，请稍后重试：${path}`);
  }
  preserve(data: Buffer): Promise<void> { return this.disk.preserve(data); }
  private ensureClosed(path: string): void {
    this.app.workspace.iterateAllLeaves(leaf => {
      if (leaf.view instanceof FileView && leaf.view.file && (leaf.view.file.path === path || leaf.view.file.path.startsWith(path + '/'))) {
        throw new Error(`文件正在打开，请关闭后同步：${leaf.view.file.path}`);
      }
    });
  }
  assertClosed(paths: string[]): void { for (const path of paths) this.ensureClosed(path); }
  /**
   * An open note with no unsaved text can be updated in place: Obsidian's
   * process/modify refresh the view, so a remote change appears while the note
   * is still open. Unsaved editor text still blocks the write, because replacing
   * the buffer under the cursor would discard what the user typed.
   */
  private assertWritable(path: string, disk: Buffer | null): void {
    const diskText = disk ? disk.toString('utf8').replace(/\r\n/g, '\n') : null;
    let blocked: string | undefined;
    this.app.workspace.iterateAllLeaves(leaf => {
      const view = leaf.view as unknown as {
        file?: { path: string } | null;
        editor?: { getValue(): string };
      };
      const open = view?.file?.path;
      if (!open || (open !== path && !open.startsWith(path + '/'))) return;
      // Attachments and PDFs have no editor buffer, so a write cannot lose input.
      if (!view.editor) return;
      if (diskText === null || view.editor.getValue() !== diskText) blocked ??= open;
    });
    if (blocked) throw new Error(`文件正在打开且有未保存修改，请保存或关闭后再同步：${blocked}`);
  }
  /**
   * Pushes a remote change into an editor that is showing the old text. Obsidian
   * does not reload an open note when the file changes underneath it, so a write
   * alone leaves the user looking at stale content. Only the differing middle of
   * the document is replaced, which keeps the cursor and undo history intact.
   */
  private refreshEditors(path: string, previous: string | null, next: string): void {
    if (previous === null) return;
    this.app.workspace.iterateAllLeaves(leaf => {
      const view = leaf.view as unknown as {
        file?: { path: string } | null;
        editor?: EditorLike;
      };
      if (view?.file?.path !== path || !view.editor) return;
      const editor = view.editor;
      // A buffer that no longer matches the old text was already refreshed by
      // Obsidian or is being typed into; either way it must not be rewritten.
      if (editor.getValue() !== previous) return;
      let start = 0;
      const shortest = Math.min(previous.length, next.length);
      while (start < shortest && previous[start] === next[start]) start++;
      let oldEnd = previous.length, newEnd = next.length;
      while (oldEnd > start && newEnd > start && previous[oldEnd - 1] === next[newEnd - 1]) { oldEnd--; newEnd--; }
      if (start === oldEnd && start === newEnd) return;
      editor.replaceRange(next.slice(start, newEnd), offset(editor.getValue(), start), offset(editor.getValue(), oldEnd));
    });
  }
  private async folders(path: string): Promise<void> {
    const parts = path.split('/'); parts.pop(); let current = '';
    for (const part of parts) {
      current = current ? current + '/' + part : part; this.safe(current);
      const item = this.app.vault.getAbstractFileByPath(current);
      if (!item) await this.app.vault.createFolder(current);
      else if (!(item instanceof TFolder)) throw new Error(`父路径被文件占用：${current}`);
    }
  }
  private async remove(path: string, expectedHash: string, expectedKind: NodeKind): Promise<void> {
    this.safe(path); this.ensureClosed(path);
    const current = await this.read(path), item = this.app.vault.getAbstractFileByPath(path);
    if (!current || hash(current) !== expectedHash || this.kind(path) !== expectedKind) throw new Error(`删除前本地发生变化：${path}`);
    if (item instanceof TFolder) {
      // Never recurse: a newly created or excluded child must stop the deletion.
      if (readdirSync(join(this.root, path)).length) throw new Error(`文件夹仍有内容，已停止删除：${path}`);
      // Obsidian 1.15.1 implements adapter.rmdir(false) using fs.rm(false),
      // which rejects directories with EISDIR. Native rmdir only removes an
      // empty directory, including when a child appears after the check above.
      this.safe(path);
      try { rmdirSync(resolve(this.root, path)); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOTEMPTY' || code === 'EEXIST') throw new Error(`文件夹出现了新内容，已停止删除，请重新预览：${path}`);
        if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') throw new Error(`文件夹被占用或无删除权限，请关闭相关程序后重试：${path}`);
        throw new Error(`无法删除空文件夹，请重新预览：${path}（${code ?? '未知错误'}）`);
      }
      // Wait for Obsidian's filesystem watcher before reusing the same path.
      for (let i = 0; i < 80 && this.app.vault.getAbstractFileByPath(path); i++) await new Promise(done => setTimeout(done, 25));
      if (this.app.vault.getAbstractFileByPath(path)) throw new Error(`文件夹已删除，等待 Obsidian 刷新后继续：${path}`);
    } else if (item instanceof TFile) await this.app.fileManager.trashFile(item);
    else throw new Error(`路径已变化：${path}`);
  }
  async apply(r: ApplyRequest): Promise<void> {
    this.safe(r.oldPath); this.safe(r.path);
    const current = await this.read(r.oldPath), currentKind = this.kind(r.oldPath), kind = r.kind ?? 'file';
    if ((current ? hash(current) : null) !== r.expectedHash || (current && currentKind !== (r.expectedKind ?? 'file'))) throw new Error(`下载期间本地发生变化，请重新预览：${r.oldPath}`);
    const target = r.path === r.oldPath ? current : await this.read(r.path);
    if (r.path !== r.oldPath && target && !(kind === 'directory' && this.kind(r.path) === 'directory')) throw new Error(`移动目标已存在：${r.path}`);
    // An in-place file update may land in a note that is open for reading.
    // Renames, type changes and deletions still wait for the editor to close.
    if (r.path === r.oldPath && kind === 'file' && currentKind === 'file' && r.content !== null) this.assertWritable(r.path, current);
    else { this.ensureClosed(r.oldPath); this.ensureClosed(r.path); }
    if (current && currentKind === 'file') await this.preserve(current);
    this.applying = true;
    try {
      if (r.content === null) {
        if (current) await this.remove(r.oldPath, r.expectedHash!, currentKind);
      } else {
        if (current && r.path === r.oldPath && currentKind !== kind) await this.remove(r.oldPath, r.expectedHash!, currentKind);
        await this.folders(r.path); this.safe(r.path);
        const existing = this.app.vault.getAbstractFileByPath(r.path);
        if (kind === 'directory') {
          if (r.content.length) throw new Error('目录内容无效');
          if (!existing) await this.app.vault.createFolder(r.path);
          else if (!(existing instanceof TFolder)) throw new Error(`目录路径被文件占用：${r.path}`);
        } else if (existing instanceof TFile && r.path === r.oldPath && currentKind === 'file') {
          if (existing.extension.toLowerCase() === 'md' && current && Buffer.from(current.toString('utf8')).equals(current) && Buffer.from(r.content.toString('utf8')).equals(r.content)) {
            await this.app.vault.process(existing, text => {
              if (hash(Buffer.from(text, 'utf8')) !== r.expectedHash) throw new Error('本地内容已变化，停止覆盖');
              return r.content!.toString('utf8');
            });
            this.refreshEditors(r.path, current!.toString('utf8').replace(/\r\n/g, '\n'), r.content.toString('utf8'));
          } else {
            const latest = Buffer.from(await this.app.vault.readBinary(existing));
            if (hash(latest) !== r.expectedHash) throw new Error('写入前本地内容已变化，停止覆盖');
            await this.app.vault.modifyBinary(existing, Uint8Array.from(r.content).buffer);
          }
        } else {
          if (existing) throw new Error(`目标路径已被占用：${r.path}`);
          await this.app.vault.createBinary(r.path, Uint8Array.from(r.content).buffer);
        }
        if (current && r.path !== r.oldPath) await this.remove(r.oldPath, r.expectedHash!, currentKind);
        const actual = await this.read(r.path);
        if (!actual || hash(actual) !== hash(r.content) || this.kind(r.path) !== kind) {
          await this.preserve(r.content); throw new Error('落盘校验失败，内容已备份，暂停同步');
        }
      }
    } finally { this.applying = false; }
  }
}
