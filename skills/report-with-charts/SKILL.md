---
name: report-with-charts
description: 生成文字、表格、图表混排的分析报告。当用户要求分析数据、写报告、做对比总结，或需要展示趋势/占比时使用。
---

# 报告与图表混排

## 输出结构

每次输出遵循「结论 → 表格 → 图表 → 说明」的顺序：

1. 先写 2-3 句结论（直接给判断，不要铺垫）
2. 明细数据用 markdown 表格
3. 数据图优先用 matplotlib 生成 PNG（样式、配色、标注都比 markdown 图表好看）
4. 最后补充口径、假设和数据来源

## 表格示例

| 指标 | 2025 Q1 | 2025 Q2 | 环比 |
|---|---|---|---|
| 收入 | 1200 | 1450 | +20.8% |

## 数据图：优先 matplotlib

趋势、对比、分布、占比这类**数据图**，一律用 Python 画成 PNG，不要用 mermaid 的 xychart/pie。
mermaid 只用于流程图、时序图、架构图这类**结构示意图**。

```python
import os
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

os.makedirs("charts", exist_ok=True)

fig, ax = plt.subplots(figsize=(8, 4.5), dpi=150)
ax.plot(years, values, marker="o", linewidth=2)
ax.set_title("China Birth Rate 1990-2024")
ax.grid(alpha=0.3)
fig.tight_layout()
fig.savefig("charts/birth_rate.png")
plt.close(fig)
```

画图要求：

- 保存到工作区的相对路径，统一放 `charts/` 下，文件名用英文短横线
- 去掉上/右边框、加浅色网格、标题和图例齐全，不要用默认大字号
- 多条序列时注明单位；数值标注不要重叠
- 中文字体缺失会显示方块，优先用英文标签；必须中文时先设置字体（如 `Noto Sans CJK SC`）

## 引用图片

保存后用**相对路径**引用，前端会签成工作区文件地址并渲染：

```markdown
![中国出生率趋势](charts/birth_rate.png)
```

不要贴 `/mnt/...`、`C:\...`、`file://` 这类绝对路径（虽然能兜底解析，但容易出错）。

## 结构示意图：mermaid

仅用于流程、时序、架构、状态机：

```mermaid
flowchart LR
    A[采集] --> B[清洗] --> C[建模] --> D[报告]
```

## 注意

- 图表只用于表达结构，不要为了好看硬加图
- 数据缺失时明确写「暂缺」，不要编造
- 长表格超过 15 行时，先给汇总行，再给明细
