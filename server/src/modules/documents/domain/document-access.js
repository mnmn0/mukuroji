/**
 * Document API が返す既定の拒否 capabilities です。
 */
export const deniedDocumentCapabilities = Object.freeze({
    canView: false,
    canEdit: false,
    canComment: false,
    canShare: false,
    canManagePermissions: false,
    canArchive: false,
    canRestore: false,
    canExport: false,
});
/**
 * Document の継承 ACL、private ACL、scope role、guest 上限を合成します。
 *
 * @param input - Principal、対象 Document、ancestor、Project role です。
 * @returns 現在 user に許可する操作 capability です。
 */
export function resolveDocumentCapabilities(input) {
    const { principal, document } = input;
    const accessLevel = resolveDocumentAccessLevel(input);
    const canView = accessLevel >= documentAccessWeights.viewer;
    const isArchived = Boolean(document.archivedAt) ||
        (input.ancestors ?? []).some((ancestor) => Boolean(ancestor.archivedAt));
    const canEdit = !isArchived &&
        principal.workspaceRole !== 'guest' &&
        accessLevel >= documentAccessWeights.editor;
    const canManage = !isArchived &&
        accessLevel >= documentAccessWeights.manager;
    return {
        canView,
        canEdit,
        canComment: !isArchived && principal.workspaceRole !== 'guest' && canView,
        canShare: canManage,
        canManagePermissions: canManage,
        canArchive: !isArchived && canManage,
        canRestore: Boolean(document.archivedAt) &&
            accessLevel >= documentAccessWeights.manager,
        canExport: canView,
    };
}
function resolveDocumentAccessLevel(input) {
    const { principal, document } = input;
    if (principal.isSystemAdmin)
        return documentAccessWeights.manager;
    let explicitLevel = resolveExplicitDocumentAccess(document, principal.memberKey);
    if (document.permission.mode === 'private') {
        return capAuthorizedScopeAccess(capGuestAccess(explicitLevel, principal.workspaceRole), input);
    }
    for (const ancestor of input.ancestors ?? []) {
        explicitLevel = Math.max(explicitLevel, resolveExplicitDocumentAccess(ancestor, principal.memberKey));
        if (ancestor.permission.mode === 'private') {
            return capAuthorizedScopeAccess(capGuestAccess(explicitLevel, principal.workspaceRole), input);
        }
    }
    const scopeLevel = resolveScopeDocumentAccess(input);
    return capAuthorizedScopeAccess(capGuestAccess(Math.max(explicitLevel, scopeLevel), principal.workspaceRole), input);
}
function resolveExplicitDocumentAccess(document, memberKey) {
    return document.permission.memberGrants.reduce((level, grant) => {
        if (grant.memberKey !== memberKey)
            return level;
        return Math.max(level, documentGrantWeights[grant.role]);
    }, documentAccessWeights.denied);
}
function resolveScopeDocumentAccess(input) {
    const { principal, document } = input;
    if (principal.workspaceRole === 'owner' || principal.workspaceRole === 'admin') {
        return documentAccessWeights.manager;
    }
    if (principal.workspaceRole === 'guest') {
        return documentAccessWeights.denied;
    }
    if (document.scope.type === 'workspace') {
        return documentAccessWeights.editor;
    }
    if (input.projectRole === 'manager')
        return documentAccessWeights.manager;
    if (input.projectRole === 'member')
        return documentAccessWeights.editor;
    if (input.projectRole === 'viewer')
        return documentAccessWeights.viewer;
    return documentAccessWeights.denied;
}
function capGuestAccess(level, workspaceRole) {
    return workspaceRole === 'guest'
        ? Math.min(level, documentAccessWeights.viewer)
        : level;
}
function capAuthorizedScopeAccess(level, input) {
    if (!input.restrictToAuthorizedScopes)
        return level;
    const authorizedRole = input.document.scope.type === 'workspace'
        ? input.workspaceScopeRole
        : input.projectRole;
    if (authorizedRole === undefined) {
        return documentAccessWeights.denied;
    }
    return Math.min(level, documentProjectRoleWeights[authorizedRole]);
}
const documentAccessWeights = {
    denied: 0,
    viewer: 1,
    editor: 2,
    manager: 3,
};
const documentGrantWeights = {
    viewer: documentAccessWeights.viewer,
    editor: documentAccessWeights.editor,
    manager: documentAccessWeights.manager,
};
const documentProjectRoleWeights = {
    viewer: documentAccessWeights.viewer,
    member: documentAccessWeights.editor,
    manager: documentAccessWeights.manager,
};
