function escapeHtml(value) {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function clean(value) {
    return String(value ?? "").replace(/\s+/g, " ").trim();
}

function taskTitle(task) {
    const number = clean(task.taskNumber);
    const name = clean(task.taskName);
    if (number && name.toLowerCase().startsWith(number.toLowerCase())) return name;
    return [number, name].filter(Boolean).join(" ") || "Task";
}

const CARDS = [
    { key: "overdue", label: "Overdue", color: "#DC2626", background: "#FEF2F2" },
    { key: "dueToday", label: "Due Today", color: "#EA580C", background: "#FFF7ED" },
    { key: "dueTomorrow", label: "Due Tomorrow", color: "#2563EB", background: "#EFF6FF" },
    { key: "remainingWeek", label: "Remaining This Week", color: "#7C3AED", background: "#F5F3FF" },
    { key: "totalPending", label: "Total Pending", color: "#1E3A5F", background: "#F8FAFC" },
    { key: "completedWeek", label: "Completed This Week", color: "#16A34A", background: "#F0FDF4" },
];

const SECTIONS = [
    { key: "overdue", title: "Overdue Tasks", color: "#DC2626", background: "#FEF2F2" },
    { key: "dueToday", title: "Due Today", color: "#EA580C", background: "#FFF7ED" },
    { key: "dueTomorrow", title: "Due Tomorrow", color: "#2563EB", background: "#EFF6FF" },
    { key: "remainingWeek", title: "Remaining Tasks This Week", color: "#7C3AED", background: "#F5F3FF" },
    { key: "completedWeek", title: "Completed Tasks This Week", color: "#16A34A", background: "#F0FDF4" },
];

export function dailyTaskSummarySubject({ dateLabel, overdueCount, dueTodayCount }) {
    return `Daily Task Summary – ${dateLabel} | ${overdueCount} Overdue | ${dueTodayCount} Due Today`;
}

function cardCell(card, count) {
    return `<td width="33%" style="padding:6px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${card.background};border:1px solid #e5e7eb;border-radius:8px;">
        <tr>
          <td style="padding:10px 8px;text-align:center;">
            <div style="font-size:20px;font-weight:700;color:${card.color};line-height:1.2;">${Number(count) || 0}</div>
            <div style="font-size:11px;color:#475569;margin-top:4px;">${escapeHtml(card.label)}</div>
          </td>
        </tr>
      </table>
    </td>`;
}

function taskRow(task) {
    const overdue = task.overdueDays
        ? `<div style="color:#DC2626;font-size:12px;font-weight:700;margin-top:2px;">${task.overdueDays} day${task.overdueDays === 1 ? "" : "s"} overdue</div>`
        : "";
    const when = task.completed
        ? `Completed ${escapeHtml(task.completedLabel || "—")}`
        : `Due ${escapeHtml(task.dueLabel || "—")}`;
    return `<tr>
      <td style="padding:10px 12px;border-bottom:1px solid #e5e7eb;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
          <tr>
            <td style="vertical-align:top;">
              <div style="font-size:14px;font-weight:700;color:#0f172a;">${escapeHtml(taskTitle(task))}</div>
              <div style="font-size:12px;color:#64748b;margin-top:3px;">${escapeHtml(task.taskType || "Task")} · ${escapeHtml(task.priority || "Medium")} · ${when}</div>
              ${overdue}
            </td>
            <td align="right" style="vertical-align:middle;white-space:nowrap;padding-left:8px;">
              <a href="${escapeHtml(task.link)}" style="color:#2563EB;font-size:12px;font-weight:700;text-decoration:none;">View Task</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>`;
}

function sectionBlock(section, tasks) {
    if (!tasks.length) return "";
    return `<tr>
      <td style="padding:14px 18px 6px;">
        <div style="background:${section.background};color:${section.color};font-size:13px;font-weight:700;padding:8px 10px;border-radius:6px;">${escapeHtml(section.title)} (${tasks.length})</div>
      </td>
    </tr>
    <tr>
      <td style="padding:0 18px 8px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:8px;">
          ${tasks.map(taskRow).join("")}
        </table>
      </td>
    </tr>`;
}

export function dailyTaskSummaryEmail({
    employeeName = "",
    dateLabel = "",
    weekLabel = "",
    counts = {},
    sections = {},
    dashboardLink = "",
} = {}) {
    const subject = dailyTaskSummarySubject({
        dateLabel,
        overdueCount: counts.overdue || 0,
        dueTodayCount: counts.dueToday || 0,
    });
    const cardRows = [CARDS.slice(0, 3), CARDS.slice(3, 6)]
        .map((row) => `<tr>${row.map((card) => cardCell(card, counts[card.key])).join("")}</tr>`)
        .join("");
    const sectionHtml = SECTIONS.map((section) => sectionBlock(section, sections[section.key] || [])).join("");
    const href = clean(dashboardLink);

    const html = `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;padding:16px 8px;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden;">
    <tr>
      <td style="background:#1e3a5f;padding:18px 20px;">
        <div style="color:#ffffff;font-size:18px;font-weight:700;">VEGA Digital</div>
        <div style="color:#ffffff;font-size:16px;font-weight:700;margin-top:4px;">Daily Task Summary</div>
        <div style="color:#d6e0ee;font-size:12px;margin-top:4px;">${escapeHtml(dateLabel)}</div>
        ${weekLabel ? `<div style="color:#d6e0ee;font-size:12px;margin-top:2px;">Reporting week: ${escapeHtml(weekLabel)}</div>` : ""}
      </td>
    </tr>
    <tr>
      <td style="padding:16px 18px 4px;color:#0f172a;font-size:14px;">Good morning, ${escapeHtml(employeeName || "there")}.</td>
    </tr>
    <tr>
      <td style="padding:8px 12px 4px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${cardRows}</table>
      </td>
    </tr>
    ${sectionHtml}
    ${href ? `<tr><td style="padding:12px 18px 18px;"><a href="${escapeHtml(href)}" style="display:block;background:#2563eb;color:#ffffff;text-decoration:none;text-align:center;font-weight:700;font-size:15px;padding:13px 16px;border-radius:8px;">Open My Task Dashboard</a></td></tr>` : ""}
    <tr>
      <td style="padding:8px 18px 18px;text-align:center;color:#64748b;font-size:12px;line-height:1.5;">
        VEGA Digital IT Solutions LLC<br>Automated ERP Task Summary
      </td>
    </tr>
  </table>
</body>
</html>`;

    return { subject, html };
}
