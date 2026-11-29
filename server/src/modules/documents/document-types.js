/** Private marker that prevents transport layers from inspecting adapter caches. */
const documentSearchAccessReadContextMarker = Symbol('DocumentSearchAccessReadContext');
/**
 * Workspace search request 単位の compact ACL read context を作成します。
 *
 * @returns 同じ request 内の候補と ancestor が共有する opaque token です。
 */
export function createDocumentSearchAccessReadContext() {
    return {
        [documentSearchAccessReadContextMarker]: true,
    };
}
