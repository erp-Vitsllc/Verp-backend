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

function cleanMultiline(value) {
    return String(value ?? "")
        .replace(/[^\S\n]+/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

function htmlText(value) {
    return escapeHtml(value).replace(/\n/g, "<br>");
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

const TONE = {
    blue: "#2563EB",
    orange: "#EA580C",
    red: "#DC2626",
    green: "#16A34A",
    grey: "#64748B",
};

const ACTIONS = {
    newTask: {
        badge: "New Task",
        tone: "blue",
        subject: "A Task Has Been Assigned to You",
        intro: "A new task has been assigned to you. Please review and take the required action.",
    },
    newSubTask: {
        badge: "New Sub Task",
        tone: "blue",
        subject: "A Sub Task Has Been Assigned to You",
        intro: "A new sub task has been assigned to you. Please review and take the required action.",
    },
    workUpdate: {
        badge: "Work Update",
        tone: "blue",
        subject: "Work Update",
        intro: "A work update was added on this task. Please review it.",
    },
    comment: {
        badge: "Comment",
        tone: "blue",
        subject: "New Comment",
        intro: "A comment was added on this task. Please review it.",
    },
    edited: {
        badge: "Edited",
        tone: "blue",
        subject: "Task Details Were Updated",
        intro: "The task details were updated. Please review the change.",
    },
    detached: {
        badge: "Detached",
        tone: "blue",
        subject: "Sub Task Detached",
        intro: "This sub task was detached and is now a separate task.",
    },
    reassigned: {
        badge: "Reassigned",
        tone: "blue",
        subject: "A Task Has Been Assigned to You",
        intro: "This task has been assigned to you. Please review and take the required action.",
    },
    returned: {
        badge: "Returned",
        tone: "blue",
        subject: "Task Returned to You",
        intro: "This task was returned to you. Please review and take the required action.",
    },
    reopened: {
        badge: "Reopened",
        tone: "blue",
        subject: "Task Reopened",
        intro: "This task was reopened. Please continue the work.",
    },
    recalled: {
        badge: "Recalled",
        tone: "blue",
        subject: "Task Recalled",
        intro: "This completed task was recalled and is no longer waiting for approval.",
    },
    dateChange: {
        badge: "Due Date",
        tone: "orange",
        subject: "Due Date Change",
        intro: "The task due date needs your review.",
    },
    reminder: {
        badge: "Reminder",
        tone: "orange",
        subject: "Task Reminder",
        intro: "This is a reminder to review the task and take the required action.",
    },
    dueToday: {
        badge: "Due Today",
        tone: "orange",
        subject: "Task Due Today",
        intro: "This task is due today. Please review and take the required action.",
    },
    overdue: {
        badge: "Overdue",
        tone: "red",
        subject: "Task Overdue",
        intro: "This task is overdue. Please review and take the required action.",
    },
    rejected: {
        badge: "Rejected",
        tone: "red",
        subject: "Task Rejected",
        intro: "This task was rejected. Please review the reason.",
    },
    completed: {
        badge: "Completed",
        tone: "green",
        subject: "Task Completed",
        intro: "This task was completed. Please review it.",
    },
    closed: {
        badge: "Closed",
        tone: "green",
        subject: "Task Closed",
        intro: "This task was closed.",
    },
    approved: {
        badge: "Approved",
        tone: "green",
        subject: "Task Approved",
        intro: "This task was approved.",
    },
    cancelled: {
        badge: "Cancelled",
        tone: "grey",
        subject: "Task Cancelled",
        intro: "This task was cancelled.",
    },
    deleted: {
        badge: "Deleted",
        tone: "grey",
        subject: "Task Deleted",
        intro: "This task was deleted. You no longer need to work on it.",
    },
};

function actionMeta(action, heading = "") {
    const key = clean(action);
    if (ACTIONS[key]) return ACTIONS[key];
    const title = clean(heading).toLowerCase();
    if (title.includes("sub")) return ACTIONS.newSubTask;
    if (title.includes("reassign")) return ACTIONS.reassigned;
    if (title.includes("assign")) return ACTIONS.newTask;
    return {
        badge: clean(heading) || "Task Update",
        tone: "blue",
        subject: clean(heading) || "Task Update",
        intro: "Please review this task and take the required action.",
    };
}

function taskRef(taskName, taskNumber) {
    const name = clean(taskName) || "Task";
    const number = clean(taskNumber);
    return number ? `${name} | ${number}` : name;
}

export function taskMailSubject({
    action = "",
    heading = "",
    actorName = "",
    recipientName = "",
    taskName = "",
    taskNumber = "",
    subject = "",
} = {}) {
    if (clean(subject)) return clean(subject);
    const meta = actionMeta(action, heading);
    const actor = clean(actorName);
    const recipient = clean(recipientName);
    let lead = meta.subject;
    if (action === "workUpdate" && actor) lead = `${actor} Added a Work Update`;
    else if (action === "comment" && actor) lead = `${actor} Added a Comment`;
    else if (action === "detached" && actor) lead = `${actor} Detached the Sub Task`;
    else if (action === "cancelled" && actor) lead = `${actor} Cancelled the Task`;
    else if (action === "closed" && actor) lead = `${actor} Closed the Task`;
    else if (action === "rejected" && actor) lead = `${actor} Rejected the Task`;
    else if (action === "completed" && actor) lead = `${actor} Completed the Task`;
    else if (action === "edited" && actor) lead = `${actor} Updated the Task`;
    else if (action === "deleted" && actor) lead = `${actor} Deleted the Task`;
    else if ((action === "newTask" || action === "newSubTask" || action === "reassigned") && actor && recipient) {
        lead = `${actor} Assigned the Task to ${recipient}`;
        if (action === "newTask") lead = "A Task Has Been Assigned to You";
        if (action === "newSubTask") lead = "A Sub Task Has Been Assigned to You";
    }
    if (recipient && actor && !["newTask", "newSubTask"].includes(action) && !lead.includes(recipient)) {
        lead = `${lead} to ${recipient}`;
    }
    return `${lead} – ${taskRef(taskName, taskNumber)}`;
}

function typePill(taskType) {
    const text = clean(taskType);
    if (!text) return "";
    const workflow = /workflow/i.test(text);
    const background = workflow ? "#F3E8FF" : "#DBEAFE";
    const color = workflow ? "#7C3AED" : "#1D4ED8";
    return `<span style="display:inline-block;background:${background};color:${color};font-size:12px;font-weight:700;padding:4px 10px;border-radius:999px;">${escapeHtml(text)}</span>`;
}

function priorityPill(priority) {
    const text = clean(priority);
    if (!text) return "";
    const key = text.toLowerCase();
    const background = key === "high" ? "#FEE2E2" : key === "low" ? "#DCFCE7" : "#FFEDD5";
    const color = key === "high" ? "#B91C1C" : key === "low" ? "#15803D" : "#C2410C";
    return `<span style="display:inline-block;background:${background};color:${color};font-size:12px;font-weight:700;padding:4px 10px;border-radius:999px;">${escapeHtml(text)}</span>`;
}

function detailRow(label, valueHtml) {
    if (!valueHtml) return "";
    return `<tr>
      <td style="padding:8px 0;color:#64748b;font-size:14px;width:42%;vertical-align:top;">${escapeHtml(label)}</td>
      <td style="padding:8px 0;color:#0f172a;font-size:14px;font-weight:600;vertical-align:top;">${valueHtml}</td>
    </tr>`;
}

/**
 * Task Manager email card. The badge, colour, subject, and intro follow the action.
 */
export function taskAssignmentEmail({
    action = "",
    heading = "Task Assigned",
    taskNumber = "",
    status = "Pending",
    taskName = "",
    description = "",
    createdAt = "",
    createdBy = "",
    assignedBy = "",
    assignedTo = "",
    actorName = "",
    recipientName = "",
    remarks = "",
    link = "",
    taskType = "",
    taskOwner = "",
    dueDate = "",
    priority = "",
    requiredAction = "",
    items = [],
    subject: subjectOverride = "",
} = {}) {
    const meta = actionMeta(action, heading);
    const name = clean(taskName) || "Task";
    const number = clean(taskNumber);
    const creator = clean(createdBy) || clean(taskOwner) || clean(assignedBy) || clean(actorName);
    const sender = clean(assignedBy) || clean(actorName) || creator;
    const assignee = clean(assignedTo) || clean(recipientName);
    const creationMail = !clean(action) || action === "newTask" || action === "newSubTask";
    const eventDescription = cleanMultiline(remarks) || cleanMultiline(requiredAction);
    const shownDescription = creationMail ? cleanMultiline(description) : eventDescription;
    const shownItems = (Array.isArray(items) ? items : [])
        .map((item) => clean(item))
        .filter(Boolean);
    const intro = creationMail
        ? (clean(requiredAction) || clean(remarks) || meta.intro)
        : meta.intro;
    const subject = taskMailSubject({
        action,
        heading,
        actorName: actorName || sender,
        recipientName: recipientName || assignee,
        taskName: name,
        taskNumber: number,
        subject: subjectOverride,
    });
    const href = clean(link);
    const tone = TONE[meta.tone] || TONE.blue;
    const rows = [
        detailRow("Task sent by", sender ? escapeHtml(sender) : ""),
        detailRow("Assigned to", assignee ? escapeHtml(assignee) : ""),
        detailRow(creationMail ? "Task description" : "Description", shownDescription ? htmlText(shownDescription) : ""),
        detailRow("Items", shownItems.length ? shownItems.map((item) => escapeHtml(item)).join("<br>") : ""),
        detailRow("Task type", typePill(taskType)),
        detailRow("Priority", priorityPill(priority)),
        detailRow("Task due date", taskMailDate(dueDate) ? escapeHtml(taskMailDate(dueDate)) : (clean(dueDate) ? escapeHtml(dueDate) : "")),
    ].join("");

    const html = `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"></head>
<body style="margin:0;padding:24px 12px;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden;">
    <tr>
      <td style="background:#1e3a5f;padding:16px 22px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
          <tr>
            <td style="color:#ffffff;font-size:18px;font-weight:700;">VEGA Digital</td>
            <td align="right" style="color:#ffffff;font-size:12px;font-weight:700;letter-spacing:0.08em;">TASK MANAGER</td>
          </tr>
        </table>
      </td>
    </tr>
    <tr>
      <td style="padding:20px 22px 8px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
          <tr>
            <td style="color:#94a3b8;font-size:13px;">${escapeHtml(number || "—")}</td>
            <td align="right" style="color:${tone};font-size:13px;font-weight:700;">${escapeHtml(meta.badge)}</td>
          </tr>
        </table>
        <div style="font-size:26px;font-weight:700;color:#0f172a;margin:10px 0 6px;">${escapeHtml(name)}</div>
        ${creator ? `<div style="color:#64748b;font-size:14px;margin:0 0 10px;">Created by ${escapeHtml(creator)}</div>` : ""}
        ${shownDescription ? `<div style="color:#334155;font-size:14px;line-height:1.5;">${htmlText(shownDescription)}</div>` : ""}
        ${shownItems.length ? `<div style="color:#334155;font-size:14px;line-height:1.5;margin-top:8px;">${shownItems.map((item) => escapeHtml(item)).join("<br>")}</div>` : ""}
      </td>
    </tr>
    <tr>
      <td style="padding:8px 22px 0;"><div style="border-top:1px solid #e5e7eb;"></div></td>
    </tr>
    <tr>
      <td style="padding:16px 22px 8px;color:#0f172a;font-size:15px;line-height:1.5;">${escapeHtml(intro)}</td>
    </tr>
    <tr>
      <td style="padding:4px 22px 8px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}</table>
      </td>
    </tr>
    ${href ? `<tr><td style="padding:12px 22px 18px;"><a href="${escapeHtml(href)}" style="display:block;background:#2563eb;color:#ffffff;text-decoration:none;text-align:center;font-weight:700;font-size:16px;padding:14px 16px;border-radius:8px;">Open Task in ERP</a></td></tr>` : ""}
    <tr>
      <td style="padding:8px 22px 20px;text-align:center;color:#64748b;font-size:13px;line-height:1.5;">
        VEGA Digital IT Solutions LLC<br>Automated ERP notification
      </td>
    </tr>
  </table>
</body>
</html>`;

    return { subject, html, badge: meta.badge, status: clean(status) };
}
