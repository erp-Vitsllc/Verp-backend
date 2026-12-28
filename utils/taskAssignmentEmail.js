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

function asDate(value) {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
}

const DATE_LABEL = new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Dubai",
});

const TIME_LABEL = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
    timeZone: "Asia/Dubai",
});

export function taskMailDate(value) {
    const date = asDate(value);
    if (!date) return "";
    return DATE_LABEL.format(date);
}

export function taskMailDateTime(value) {
    const date = asDate(value);
    if (!date) return "";
    const clock = TIME_LABEL.format(date).replace(/\s*([ap]m)$/i, (_, mark) => ` ${mark.toUpperCase()}`);
    return `${DATE_LABEL.format(date)}, ${clock}`;
}

function statusColors(status) {
    const text = clean(status).toLowerCase();
    if (text.includes("pending")) return { background: "#FDE7D6", color: "#C2410C" };
    if (text.includes("progress")) return { background: "#DBEAFE", color: "#1D4ED8" };
    if (text.includes("complete") || text.includes("approved")) return { background: "#DCFCE7", color: "#15803D" };
    if (text.includes("reject") || text.includes("cancel")) return { background: "#FEE2E2", color: "#B91C1C" };
    return { background: "#F1F5F9", color: "#334155" };
}

function fieldLine(label, value) {
    const text = String(value ?? "").trim();
    if (!text) return "";
    return `<p style="margin:0 0 12px;font-size:15px;line-height:1.45;color:#0f172a;"><strong>${escapeHtml(label)}:</strong> ${escapeHtml(text).replace(/\n/g, "<br>")}</p>`;
}

/**
 * Card used when a task is assigned or reassigned.
 * The employee receives it at their company email address.
 */
export function taskAssignmentEmail({
    heading = "Task Assigned",
    taskNumber = "",
    status = "Pending",
    taskName = "",
    description = "",
    createdAt = "",
    assignedBy = "",
    assignedTo = "",
    updatedBy = "",
    updatedAt = "",
    remarks = "",
    link = "",
    taskType = "",
    taskOwner = "",
    dueDate = "",
    requiredAction = "",
    subject: subjectOverride = "",
} = {}) {
    const title = clean(heading) || "Task Assigned";
    const name = clean(taskName) || "Task";
    const number = clean(taskNumber);
    const state = clean(status) || "Pending";
    const pill = statusColors(state);
    const subjectPrefix = /reassign/i.test(title)
        ? "Task reassigned to you"
        : /notification/i.test(title)
            ? "Task notification"
            : "Task assigned to you";
    const subject = clean(subjectOverride) || `${subjectPrefix}: ${name}`;
    const created = taskMailDate(createdAt);
    const updated = taskMailDateTime(updatedAt);
    const href = clean(link);
    const latest = [
        fieldLine("Updated By", updatedBy),
        fieldLine("Updated Date", updated),
        fieldLine("Remarks", remarks),
    ].join("");

    const html = `<!DOCTYPE html>
<html>
<body style="margin:0;padding:24px 12px;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden;">
    <tr>
      <td style="background:#1b365d;padding:18px 22px;">
        <div style="color:#ffffff;font-size:20px;font-weight:700;letter-spacing:0.04em;">VEGA DIGITAL</div>
        <div style="color:#d6e0ee;font-size:13px;margin-top:4px;">VERP – Task Management</div>
      </td>
    </tr>
    <tr>
      <td style="padding:22px 22px 8px;">
        <div style="font-size:22px;font-weight:700;color:#111827;margin:0 0 16px;">${escapeHtml(title)}</div>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
          <tr>
            <td style="color:#64748b;font-size:14px;">Task No: ${escapeHtml(number || "—")}</td>
            <td align="right">
              <span style="display:inline-block;background:${pill.background};color:${pill.color};font-size:12px;font-weight:700;padding:5px 10px;border-radius:999px;">${escapeHtml(state)}</span>
            </td>
          </tr>
        </table>
      </td>
    </tr>
    <tr>
      <td style="padding:8px 22px 4px;">
        ${fieldLine("Task Number", number)}
        ${fieldLine("Task Type", taskType)}
        ${fieldLine("Task Name", name)}
        ${fieldLine("Task Description", description)}
        ${fieldLine("Created Date", created)}
        ${fieldLine("Task Owner", taskOwner)}
        ${fieldLine("Assigned By", assignedBy)}
        ${fieldLine("Current Assignee", assignedTo)}
        ${fieldLine("Due Date", taskMailDate(dueDate) || dueDate)}
      </td>
    </tr>
    ${latest ? `<tr><td style="padding:4px 22px 0;"><div style="border-top:1px solid #e5e7eb;margin:8px 0 16px;"></div><div style="font-size:16px;font-weight:700;color:#111827;margin:0 0 12px;">Latest Update</div>${latest}</td></tr>` : ""}
    ${requiredAction ? `<tr><td style="padding:4px 22px 8px;"><div style="font-size:16px;font-weight:700;color:#111827;margin:0 0 12px;">Required Action</div>${fieldLine("Action", requiredAction)}</td></tr>` : ""}
    ${href ? `<tr><td style="padding:8px 22px 18px;"><a href="${escapeHtml(href)}" style="display:block;background:#2563eb;color:#ffffff;text-decoration:none;text-align:center;font-weight:700;font-size:16px;padding:14px 16px;border-radius:8px;">Open Task in ERP<span style="display:block;font-size:12px;font-weight:400;margin-top:4px;">&#8599;</span></a></td></tr>` : ""}
    <tr>
      <td style="padding:8px 22px 20px;border-top:1px solid #e5e7eb;text-align:center;color:#64748b;font-size:13px;line-height:1.5;">
        VEGA Digital IT Solutions LLC<br>Automated ERP Task Notification
      </td>
    </tr>
  </table>
</body>
</html>`;

    return { subject, html };
}
