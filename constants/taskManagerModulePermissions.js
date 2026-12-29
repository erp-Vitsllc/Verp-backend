/**
 * Task Manager permission tree — used by services/permissionService.js.
 * Keep in sync with VERP_frontend/src/constants/taskManagerModulePermissions.js.
 */
export const TASK_MANAGER_MODULE = {
    id: 'task_manager',
    label: 'Task Manager',
    parent: null,
    hasDownload: false,
    children: [
        { id: 'task_manager_mine', label: 'My Open Task', parent: 'task_manager', hasDownload: false },
        { id: 'task_manager_all', label: 'All Task', parent: 'task_manager', hasDownload: false },
        { id: 'task_manager_created', label: 'Created by Me', parent: 'task_manager', hasDownload: false },
        { id: 'task_manager_approval', label: 'Awaiting Approval', parent: 'task_manager', hasDownload: false },
        { id: 'task_manager_acceptance', label: 'Pending for Acceptance', parent: 'task_manager', hasDownload: false },
        { id: 'task_manager_overdue', label: 'Over Due', parent: 'task_manager', hasDownload: false },
        { id: 'task_manager_completed', label: 'Completed Task', parent: 'task_manager', hasDownload: false },
        { id: 'task_manager_cancelled', label: 'Cancelled Task', parent: 'task_manager', hasDownload: false },
        { id: 'task_manager_project', label: 'Project Task', parent: 'task_manager', hasDownload: false },
    ],
};
