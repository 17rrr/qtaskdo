/**
 * 作业列表的读取与勾选属于同一份可见结果。界面只负责渲染，
 * 不能让定时刷新或较慢的旧筛选重新发布已失效的记录。
 */
export function createAssignmentList({ readQuery, readRows, onQueryChange, onRows }) {
  let query = null;
  let request = null;
  let visible = new Set();
  const selected = new Set();

  async function load() {
    const key = readQuery();
    request?.abort();
    const controller = new AbortController();
    request = controller;

    if (key !== query) {
      query = key;
      visible.clear();
      selected.clear();
      onQueryChange();
    }
    // 搜索框有防抖，即使新请求还没发出，旧查询也可能已不是用户当前的选择。
    const isCurrent = () => !controller.signal.aborted && readQuery() === key;
    try {
      const rows = await readRows(key, controller.signal);
      if (!isCurrent()) return;
      visible = new Set(rows.map((row) => row.id));
      for (const id of selected) if (!visible.has(id)) selected.delete(id);
      onRows(rows);
    } catch (error) {
      if (!isCurrent()) return;
      if (!visible.size) onRows([]);
      throw error;
    } finally {
      if (request === controller) request = null;
    }
  }

  return {
    load,
    isSelected: (id) => selected.has(id),
    selectedIds: () => [...selected],
    setSelected(id, checked) {
      if (checked && visible.has(id)) selected.add(id);
      else selected.delete(id);
    },
    clearSelection: () => selected.clear(),
  };
}
