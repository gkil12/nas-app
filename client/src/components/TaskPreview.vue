<script setup lang="ts">
import { computed } from 'vue';
import type { SourceFile } from '../core/source';
import { isMediaKey, MEDIA_KEY_PREFIX } from '../platform/native-media';
import { kindOf } from '../shared/mediaKind';
import { useGalleryStore } from '../stores/gallery';

const props = defineProps<{ file: SourceFile }>();
const gallery = useGalleryStore();
const kind = computed(() => kindOf(props.file.name));
const preview = computed(() => {
  const key = props.file.key;
  if (!isMediaKey(key)) return '';
  return gallery.thumbUrl({ id: key.slice(MEDIA_KEY_PREFIX.length), isVideo: kind.value === 'video' });
});
</script>

<template>
  <view class="task-preview" aria-hidden="true">
    <image v-if="preview" class="cached-photo" :src="preview" mode="aspectFill" />
    <image v-else class="action-symbol" :src="kind === 'photo' || kind === 'video' ? '/static/nav/media.svg' : '/static/nav/document.svg'" />
  </view>
</template>

<style scoped>
.task-preview { flex: none; display: grid; place-items: center; width: 45px; height: 45px; border-radius: 10px; background: var(--soft); overflow: hidden; }
.cached-photo { width: 100%; height: 100%; }
</style>
