import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { FolderInput, FolderOutput, GitBranch, History, Loader2, RefreshCw, Trash2 } from 'lucide-react'
import type { StudioIpc } from '../lib/ipc'
import { useArchiveMedia, useVisibleThumbnails } from '../lib/useArchiveMedia'
import { useRetouchChoices, useRetouchHistory } from '../lib/useRetouchHistory'
import type { ArchiveEntry } from '../types/domain'
import type { RetouchVersion } from '../types/retouch'
import { GalleryDialog } from './GalleryDialogs'
import { RetouchDiff, RetouchStudioCompare, versionName } from './RetouchStudioCompare'
import { actionName } from './RetouchStudioTools'

interface Props {
  client: StudioIpc
  source: ArchiveEntry | null
  revision: string
  onGalleryChange: (deleted?: string[]) => void
  onEdit: (image: ArchiveEntry) => void
}

function groupByRequest(rows: RetouchVersion[]) {
  const groups = new Map<string, RetouchVersion[]>()
  for (const row of rows) {
    const group = groups.get(row.groupId) ?? []
    group.push(row)
    groups.set(row.groupId, group)
  }
  return [...groups.values()].map((group) => group.sort((a, b) => a.ordinal - b.ordinal))
}

function stamp(row: RetouchVersion) {
  return new Date(row.image.createdAt * 1000).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  })
}

function DeleteDialog({ versions, thumbnails, preview, busy, onClose, onConfirm }: {
  versions: RetouchVersion[], thumbnails: Record<string, string>, preview: boolean, busy: boolean,
  onClose: () => void, onConfirm: () => void
}) {
  const inGallery = versions.filter((row) => row.inGallery).length
  const cancel = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => { cancel.current?.focus({ preventScroll: true }) }, [])
  return (
    <GalleryDialog title="删除微调图像？" kind="delete" onClose={onClose}>
      <div className="gallery-delete-body">
        <h2><Trash2 />删除微调图像？</h2>
        <div className="gallery-delete-target">
          <strong>已选 {versions.length} 张{inGallery > 0 && '，其中 ' + inGallery + ' 张也会从主图库移除'}</strong>
          <ul className="rt-delete-list">
            {versions.map((version) => {
              const { image, inGallery, role } = version
              return (
                <li key={image.id}>
                  {thumbnails[image.id] && <img alt="" src={thumbnails[image.id]} />}
                  <span>{versionName({ image, version })} {role}</span>
                  {image.starred && <small className="rt-amber">已收藏</small>}
                  {inGallery && <small className="rt-mint">主图库</small>}
                </li>
              )
            })}
          </ul>
        </div>
        <p>保留原图和其他版本，包括从所选图像继续微调的结果。</p>
        <p className="gallery-delete-warning">{preview ? '离线预览只删除本页记录，不影响本地文件。'
          : '将永久删除所选版本的本地 PNG 和微调记录，无法撤销。'}</p>
        <footer>
          <button ref={cancel} type="button" className="outline sm" disabled={busy}
            data-help="保留图像和勾选状态，返回微调历史。" onClick={onClose}>取消</button>
          <button type="button" className="outline sm gallery-remove-file" disabled={busy}
            data-help={preview ? '删除本页所选的模拟图像。' : '永久删除所选微调版本和文件，保留原图和其他版本。'}
            onClick={onConfirm}>{busy ? '正在删除…' : '确认删除'}</button>
        </footer>
      </div>
    </GalleryDialog>
  )
}

export function RetouchStudioHistory({ client, source, revision, onGalleryChange, onEdit }: Props) {
  const history = useRetouchHistory(client.retouch, source, revision)
  const { rows, right, leftId, loading, disabled, error, checked, all } = history
  const { choices, options, left, missing } = useRetouchChoices(client.retouch, source, rows, right, leftId)
  const groups = useMemo(() => groupByRequest(rows), [rows])
  const images = useMemo(() => rows.map((row) => row.image), [rows])
  const retained = useMemo(() => [...choices.values()].map(({ image }) => image), [choices])
  const { thumbnails, inspections, ensureImage, ensureThumbnail } = useArchiveMedia(client, undefined, 0, retained, images)
  const list = useRef<HTMLDivElement>(null)
  useVisibleThumbnails(list, images, ensureThumbnail)
  const reference = left?.image
  useEffect(() => {
    if (right) ensureImage(right.image)
    if (reference) ensureImage(reference)
  }, [right, reference, ensureImage])

  return (
    <div className="rt-body">
      {right ? (
        <RetouchStudioCompare left={left} right={{ image: right.image, version: right }} options={options}
          onLeft={history.setLeftId} onEdit={onEdit} inspections={inspections}
          onRetry={(image) => ensureImage(image, true)} disabled={disabled} />
      ) : (
        <div className="rt-empty">
          {loading ? <><Loader2 className="spin" /><p role="status">正在读取微调历史…</p></> :
            <><History /><h3>{error ? '无法读取微调历史' : all ? '还没有微调结果' : '这张图还没有微调结果'}</h3>
              <p>{source ? '可切到微调工具继续编辑，或查看全部作品的历史。' : '在画布或主图库打开一张图进行微调，结果会保存在这里。'}</p>
            </>}
        </div>
      )}
      <aside className="rt-inspector rt-history" aria-label="历史版本">
        <header className="rt-row">
          <h3><History />微调历史</h3>
          {source && (
            <button type="button" className="text-button" data-help="切换本图所有分支与全部作品的历史。"
              disabled={disabled} onClick={history.toggleAll}>{all ? '只看本图' : '查看全部作品'}</button>
          )}
          <button type="button" className="icon-btn-sm" aria-label="刷新微调历史" disabled={disabled}
            data-help="从本机再次读取微调历史，不会重新出图。" onClick={history.retry}>
            <RefreshCw className={loading ? 'spin' : undefined} />
          </button>
        </header>
        {error && <p className="rt-history-note danger-text" role="alert">{error}</p>}
        {history.cleanupWarning && <p className="rt-history-note rt-amber" role="alert">{history.cleanupWarning}</p>}
        {missing && <p className="rt-history-note rt-amber">原图已移走或无法读取，仍可比较和继续修改已有版本。</p>}
        <div ref={list} className="rt-scroll rt-history-list" role="region" aria-label="微调版本列表" tabIndex={0}>
          {right && <RetouchDiff left={left} right={{ image: right.image, version: right }} inspections={inspections} />}
          {groups.map((group) => {
            const first = group[0]
            const origin = choices.get(first.sourceId)
            const from = first.rootId === first.sourceId ? '原图' : origin ? versionName(origin) : '版本 ' + first.sourceId.slice(-6)
            return (
              <section key={first.groupId} className="rt-group" aria-label={'来自' + from + '的微调'}>
                <header className="rt-row">
                  <strong>{actionName(first.draft)}</strong>
                  <span className="muted-caption">{stamp(first)}</span>
                </header>
                <p className="muted-caption"><GitBranch />来自{from}{group.length > 1 && ' · 同组 ' + group.length + ' 张'}</p>
                <div className="rt-versions">
                  {group.map((version) => {
                    const { image, inGallery, role } = version
                    const name = versionName({ image, version })
                    return (
                      <div key={image.id} className="rt-version" data-image-id={image.id}>
                        <button type="button" className="rt-thumb" disabled={disabled} aria-label={'对比 ' + name + ' ' + role}
                          aria-pressed={image.id === right.image.id} onClick={() => history.pick(image.id)}
                          data-help="在右侧查看这个版本。仅切换对照图，不会触发助手分析。">
                          <span><img src={thumbnails[image.id] || undefined} alt="" /></span>
                          <small>{role || '版本 ' + (version.ordinal + 1)}</small>
                        </button>
                        <label className="checkbox-row">
                          <input type="checkbox" disabled={disabled} aria-label={'勾选 ' + name + ' ' + role}
                            checked={checked.includes(image.id)} onChange={() => history.check(image.id)} />
                          <span className={inGallery ? 'rt-mint' : ''}>{inGallery ? '主图库' : '仅历史'}</span>
                        </label>
                      </div>
                    )
                  })}
                </div>
              </section>
            )
          })}
          {history.more && (
            <button type="button" className="outline sm full-width" disabled={disabled}
              data-help="加载更早的版本，并将它们加入可选的对照列表。" onClick={history.loadMore}>
              加载更早的版本
            </button>
          )}
        </div>
        <footer className="rt-gallery-actions">
          {history.notice && <p className="rt-mint" role="status">{history.notice}</p>}
          {right && (
            <div className="rt-row">
              <strong>{checked.length ? '已勾选 ' + checked.length + ' 张' : '操作当前版本 · 可勾选多张'}</strong>
              <button type="button" className="text-button rt-delete" onClick={history.requestDelete}
                disabled={disabled || history.includesSource}
                data-help="核对要删除的微调图像。确认后永久删除所选版本的文件和记录。">
                <Trash2 />删除图像
              </button>
            </div>
          )}
          {history.includesSource ? <p className="rt-amber">包含当前修改起点。请关闭工作台，再从图库打开微调历史删除。</p>
            : <p className="muted-caption">移回历史或加入主图库都会保留本地文件。</p>}
          <div className="rt-row rt-move">
            <button type="button" className="outline sm" disabled={disabled || !history.remove.length}
              data-help="从主图库隐藏选中的微调版本，保留文件、来源和收藏状态。"
              onClick={() => history.move(false, onGalleryChange)}><FolderOutput />移回微调历史</button>
            <button type="button" className="outline sm" disabled={disabled || !history.add.length}
              data-help="让选中的微调版本在主图库和最近作品中可见。"
              onClick={() => history.move(true, onGalleryChange)}><FolderInput />加入主图库</button>
          </div>
        </footer>
      </aside>
      {history.deletion && <DeleteDialog versions={history.deletion} thumbnails={thumbnails}
        preview={client.preview} busy={history.busy} onClose={history.cancelDelete}
        onConfirm={() => history.confirmDelete(onGalleryChange)} />}
    </div>
  )
}
