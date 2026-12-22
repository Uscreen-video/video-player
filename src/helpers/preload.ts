export const defaultPreload = (video: HTMLVideoElement) => {
  if (video.hasAttribute("preload")) return;
  video.setAttribute("preload", "metadata");
};
