import { onActivated, onBeforeMount, onDeactivated, onScopeDispose, ref, watch, type Ref } from 'vue';

import { NotificationService } from '~/services/notification.service';

/** History and lists also refresh from other views. Keep their temporary feedback only until the retry can take over. */
export function usePageNotice(failure: Ref<unknown>) {
  const viewActive = ref(false);
  let notice: ReturnType<typeof NotificationService.message.error> | undefined;

  /** Leave edits and other views’ messages alone. */
  function dismiss() {
    notice?.destroy();
    notice = undefined;
  }

  watch([viewActive, failure], dismiss, { flush: 'sync' });
  onScopeDispose(dismiss);

  /** A mounted page already exposes the failed read as an alert. */
  function report(title: string) {
    if (viewActive.value) return;
    dismiss();
    notice = NotificationService.message.error(title);
  }

  return { viewActive, report };
}

/** Mark the view active before its first read, including when KeepAlive mounts and activates it together. */
export function usePageActivation(active: Ref<boolean>, reload: () => void) {
  const activate = () => {
    if (active.value) return;
    active.value = true;
    return reload();
  };
  const deactivate = () => {
    active.value = false;
  };
  onBeforeMount(activate);
  onActivated(activate);
  onDeactivated(deactivate);
  onScopeDispose(deactivate);
}
