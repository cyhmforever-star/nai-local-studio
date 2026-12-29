// New controls can put the description next to their action with data-help.
// Existing repeated actions share text, including buttons with only an aria-label.
const descriptions: Record<string, string> = {
  工作台: '回到画布，编辑提示词、底图和生成参数',
  图库: '浏览、搜索和管理已归档的作品',
  令牌与设置: '管理 NovelAI 令牌、归档目录、生成偏好和应用更新',
  扣费保护: '关闭保护后，付费生成可能直接提交',
  扣费保护已关: '开启保护，在付费生成前核对预计消耗',
  参数与参考: '跳到模型、尺寸与采样设置',
  底图与参考: '跳到底图重绘、精准参考和 Vibe 设置',
  素材库: '跳到保存的词条、角色卡、穿搭和提示词组',
  提示词与多角色: '编辑正反向提示词、角色描述和位置',
  'Medium (14步极速)': '请求 14 步快速生成，有精准参考时会升至 High',
  'High (标准高精)': '使用标准高精模式，可手动调整步数',
  选择重绘底图: '选择本地图片作为下一次重绘的起点',
  更换底图: '用另一张本地图片替换重绘底图',
  '添加精准参考图，可多选': '选择一张或多张图片作为精准参考，生效时有附加费',
  从图片创建: '从图片添加 Vibe，生成时新编码可能扣费',
  含原图和遮罩另存: '备份含原图和遮罩的 Vibe 包，注意保护隐私',
  填入示例提示词: '把示例文字填入提示词编辑区',
  添加角色: '添加一名角色，单独填写描述与位置',
  指定坐标: '在画面中为这名角色设置位置',
  '改为 AI 排布': '清除指定位置，让模型安排这名角色',
  存为角色卡: '打开或收起角色卡保存表单',
  确认保存角色卡: '按当前名称和参考设置将角色存入素材库',
  移除穿搭: '移除这名角色的穿搭，保留手写提示词',
  追加画师串: '把这组画师词追加到正向提示词末尾',
  另存为画师串: '用词条内容新建画师串，保留原词条',
  应用提示词组: '替换正反向提示词，保留挂载词条、角色和生成参数',
  确认替换: '用这组内容替换两栏提示词，空栏将清空',
  穿上: '为选中的角色应用这套穿搭，保留手写提示词',
  挂载至配方: '让生成时使用这个词条，保留提示词原文',
  取消挂载: '从当前配方卸下词条，素材库中的内容保留',
  插入提示词: '将这段词条文字插入正向提示词',
  载入角色: '把角色卡中的描述和绑定参考载入当前配方',
  插入通配符: '插入通配符，生成时从候选项中抽取内容',
  展开全文: '查看这条素材的完整内容',
  收起: '收起全文，恢复简短预览',
  清空素材搜索: '清空搜索词，查看当前分类的全部素材',
  取消编辑: '放弃本次编辑并清空表单',
  确认删除: '从本机素材库删除这条素材',
  放弃草稿并编辑: '丢弃未保存的草稿，打开所选素材',
  调参数: '定位到左侧底图重绘设置',
  移除底图: '仅从本次配方移除底图，保留原图文件',
  取消读取: '停止载入新底图，保留原先的设置',
  适应窗口: '缩放图片，让整张图在窗口中可见',
  实际尺寸: '按原图像素大小查看细节',
  重试预览: '重新读取这张图的预览，不会重新生成',
  '锁定此 Seed': '用这张图的种子固定后续生成的随机起点',
  已收藏: '取消这张作品的收藏标记',
  收藏: '标记这张作品，方便在图库按收藏筛选',
  换用此图作底图: '替换当前重绘底图，保留提示词和采样参数',
  设为底图: '将这张图用作重绘底图，保留提示词和采样参数',
  已用作底图: '这张图已经是当前重绘底图',
  逆向回填参数: '将这张图的生成参数载入工作台',
  重新预估: '重新核算当前参数的预计消耗',
  调回基础范围: '调整画幅、步数和单次张数，再次估算费用',
  费用明细: '查看预计费用、减免条件和附加费',
  'XY 矩阵': '设置要对比的参数组合，预估整组生成费用',
  更换共享随机种子: '为各组参数抽取同一个新种子，便于对比',
  '生成 / 加入队列': '按当前配方和重复次数提交生成，可能消耗 Anlas',
  清理已完成: '核对要清理的已结束任务，保留已归档的图片',
  确认移除: '移除这条队列记录，保留已归档的图片',
  确认清理: '清除列出的已结束任务，保留已归档的图片',
  刷新队列: '重新读取队列状态和任务进度',
  核对账户余额: '刷新账户余额，便于核实可能发生的扣费',
  确认手动重试: '上次请求可能已处理，再次提交可能重复扣费',
  仅重试本地归档: '将已收到的图片重新存档，不会再次请求生成',
  仅重试本地拼图: '用已归档的图片重新拼接矩阵，不会再次请求生成',
  重试: '重新加载工作台',
  重试读取队列: '重新读取任务状态，不会重新提交任务',
  重试读取素材: '重新读取当前分类下的本地素材',
  重试读取图库: '按当前筛选条件重新查询图库',
  重新扫描归档目录: '检查归档文件，重建缺失的图库记录',
  更改归档目录: '更换保存新作品的文件夹',
  选择归档目录: '指定保存新作品的文件夹',
  清空搜索词: '清空图库搜索框，保留其他筛选条件',
  清除筛选: '清空搜索词及筛选条件，返回图库首页',
  上一页: '查看上一页作品',
  下一页: '查看下一页作品',
  上一张: '在大图中查看上一张作品',
  下一张: '在大图中查看下一张作品',
  原始配方: '查看生成前填写的提示词原文',
  展开后: '查看词条和通配符展开后的提示词',
  '导出含 Vibe 向量的 PNG 副本': '另存含 Vibe 编码的图片副本，保留原图',
  删除记录: '选择只移出图库索引或同时删除本地文件',
  仅移出索引: '从图库索引移除，保留本地文件',
  '同时删除本地 PNG': '移除图库记录并删除对应的本地 PNG 文件',
  使用默认目录: '恢复应用默认的作品归档位置',
  保存目录: '将输入的路径设为作品归档位置',
  选择目录: '选择保存新作品的本地文件夹',
  保存令牌: '在本机保存输入的 NovelAI 令牌',
  更新令牌: '用新输入的令牌替换本机保存的令牌',
  清除令牌: '打开确认提示，准备移除本机保存的令牌',
  确认清除: '移除本机令牌并清空输入框',
  测试连接: '用已保存的令牌检查账户连接',
  刷新订阅: '更新账户的订阅状态与余额',
  检查更新: '检查是否有可安装的新版本',
  重试检查: '重新检查可用的应用更新',
  '正在检查…': '正在检查新版本，请稍候',
  一键更新: '下载并安装新版本，随后应用会自动重启',
  取消: '取消本次操作并返回',
}

export function buttonHelpText(button: HTMLElement, title?: string | null): string {
  const explicit = button.dataset.help?.trim()
  if (explicit) return explicit
  const text = (button.textContent || '').trim().replace(/\s+/g, ' ')
  const label = button.getAttribute('aria-label') || text || (button instanceof HTMLInputElement ? button.value : '')
  const pressed = button.getAttribute('aria-pressed') === 'true'
  if (button.matches('summary')) {
    const section = button.querySelector('.xy-show-breakdown') ? '费用明细' : text.split('⌘')[0].trim()
    return (button.closest('details')?.open ? '收起' : '展开') + section
  }
  if (button.matches('.parameter-upload.at-limit')) return '先移除已有参考图，再添加新图片'
  if (button.closest('.model-grid')) return `选择 ${text} 模型 · ${title || '用于后续生成'}`
  if (button.closest('.resolution-presets')) return `设置生成尺寸为${label}`
  if (button.closest('.gallery-tags')) return pressed ? '移除此标签筛选' : '仅显示包含此标签的作品'
  if (button.closest('.mounted-snippets-bar')) return descriptions.取消挂载
  if (button.closest('.xy-suggestions')) {
    if (text.startsWith('+')) return '将这个词条添加到当前轴的取值列表'
    if (text.startsWith('一键填入')) return '同时比较快速和标准高精两种模式'
    return pressed ? '从当前轴移除这个采样器' : '将这个采样器加入对比'
  }
  if (button.matches('.library-editor-toggle')) {
    return button.getAttribute('aria-expanded') === 'true' ? '收起素材编辑表单，保留草稿' : '展开素材编辑表单'
  }
  if (button.matches('.sub-tabs button')) return `查看和编辑${text}${title ? ' · ' + title : ''}`
  if (button.matches('.library-card-title button')) return label.startsWith('编辑') ? '打开这条素材进行修改' : '查看删除这条素材的确认提示'
  if (button.matches('.gallery-tile')) return '选中作品，查看大图预览、提示词与生成参数'
  if (button.matches('.gallery-star')) return pressed ? descriptions.已收藏 : descriptions.收藏
  if (button.matches('.gallery-stars')) return pressed ? '取消收藏筛选，显示其他作品' : '仅显示已收藏的作品'
  if (button.matches('.filmstrip-item')) return '将这张近期作品显示在画布中'
  if (button.matches('.base-thumbnail')) return '放大查看当前重绘底图'
  if (button.matches('.base-removed button') && text === '撤销') return '恢复刚刚移除的底图'
  if (button.matches('.queue-item-actions button')) {
    if (text === '取消' || text === '已请求取消') return '请求停止任务，已发出的请求仍可能扣费'
    if (text === '重试') return '重新核价并请求生成，可能消耗 Anlas'
    if (label.startsWith('移除队列项')) return '核对并移除这条队列记录'
  }
  if (button.matches('.confirm-spend')) return '接受所列费用并执行，可能产生实际扣费'
  if (text.startsWith('提交 XY')) return '提交矩阵中的全部生成任务，可能消耗 Anlas'
  if (text.startsWith('生成队列') || text.startsWith('队列 ')) return '查看任务进度，暂停、恢复或管理队列'
  if (label.startsWith('移除 Vibe')) return '从当前配方移除这个 Vibe'
  if (label.startsWith('移除精准参考')) return '从当前配方移除这张精准参考图'
  if (button.hasAttribute('aria-keyshortcuts')) return '将修改保存到素材库，也可按 Ctrl / ⌘ + Enter'
  if (text.startsWith('新建')) return `打开表单，填写新的${text.slice(2)}`
  if (text === '添加角色' && title) return title
  if (button.matches('.gallery-use-base') && title) return title
  if (Object.hasOwn(descriptions, label)) return descriptions[label]
  if (Object.hasOwn(descriptions, text)) return descriptions[text]
  if (title) return title
  if (label.startsWith('关闭')) return label
  return label ? `执行「${label}」` : '执行此按钮的操作'
}
