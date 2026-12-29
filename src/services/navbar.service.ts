import { ref } from 'vue';

export class NavbarService {
  static readonly ref = ref<HTMLElement>();
  static readonly open = ref(false);
  static readonly drawer = ref(false);
  static readonly dropdown = ref(false);
  static readonly isHover = ref(false);
  static readonly isFocus = ref(false);

  static hideDrawer() {
    NavbarService.ref.value?.querySelector<HTMLElement>(':focus')?.blur();
    NavbarService.isHover.value = false;
    NavbarService.isFocus.value = false;
    NavbarService.dropdown.value = false;
  }

  static destroy() {
    this.ref.value = undefined;
    this.open.value = false;
    this.drawer.value = false;
    this.dropdown.value = false;
    this.isHover.value = false;
    this.isFocus.value = false;
  }
}
