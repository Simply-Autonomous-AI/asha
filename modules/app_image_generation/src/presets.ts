// The composer's quick edits (docs/plans/archive/image-generation.md R44; the owner, 2026-12-06: "There should be suggestion
// pills for standard types of edits"): each a short label and the whole instruction its pill sends, fixed, as an edit
// of the chosen image. Pure data: home.ts draws the pills and sends the request. An instruction says what to change
// and what to keep, in the detail an edit model reads; it opens with a capital, as a message of its own does.

/** One quick edit: the pill's label, the instruction it sends, and which of the page's four accents colours it. */
export interface EditPreset {
  readonly label: string;
  readonly prompt: string;
  readonly tone: 'blue' | 'amber' | 'media' | 'green';
}

export const EDIT_PRESETS: readonly EditPreset[] = [
  {
    label: 'Watercolor',
    prompt:
      'Transform this image into a highly detailed watercolor painting with soft flowing brushstrokes, delicate washes of colour, subtle blending of pigments, visible paper texture and gentle gradients. Keep the subject and the composition as they are.',
    tone: 'blue',
  },
  {
    label: 'Oil painting',
    prompt:
      'Transform this image into a classical oil painting with thick textured brushstrokes, rich deep colours, visible canvas texture, soft glowing light and painterly edges. Keep the subject and the composition as they are.',
    tone: 'amber',
  },
  {
    label: 'Pencil sketch',
    prompt:
      'Transform this image into a detailed graphite pencil sketch on white paper with fine line work, cross-hatched shading, soft smudged tones and no colour. Keep the subject and the composition as they are.',
    tone: 'green',
  },
  {
    label: 'Cartoon',
    prompt:
      'Transform this image into a highly detailed vibrant cartoon illustration with bold outlines, vivid saturated colours, clean smooth lines, expressive features and simple dynamic shading. Keep the subject and the composition as they are.',
    tone: 'media',
  },
  {
    label: 'Anime',
    prompt:
      'Transform this image into a Japanese anime illustration with clean line art, cel shading, large expressive eyes, vivid colours and a softly painted background. Keep the subject and the composition as they are.',
    tone: 'blue',
  },
  {
    label: 'Pixel art',
    prompt:
      'Transform this image into retro 16-bit pixel art with large crisp square pixels, a limited colour palette, hard edges and no smoothing. Keep the subject and the composition as they are.',
    tone: 'amber',
  },
  {
    label: 'Stained glass',
    prompt:
      'Transform this image into a stained glass artwork with vivid translucent colours, bold dark lead lines between intricate glass panels, rich jewel tones and light shining through the glass, in the style of a cathedral window. Keep the subject and the composition as they are.',
    tone: 'green',
  },
  {
    label: 'Impressionist',
    prompt:
      'Transform this image into a French impressionist painting with visible textured brushstrokes, luminous pastel colours, dappled light and a dreamy atmosphere. Keep the subject and the composition as they are.',
    tone: 'media',
  },
  {
    label: 'Remove background',
    prompt:
      'Remove the background of this image and replace it with a plain white background. Keep the main subject exactly as it is, with clean edges.',
    tone: 'blue',
  },
  {
    label: 'Make it night',
    prompt:
      'Change this image to night time: a dark sky with stars, cool moonlight, deep shadows and any lamps or windows glowing warmly. Change nothing else in the scene.',
    tone: 'amber',
  },
  {
    label: 'Add snow',
    prompt:
      'Add snow to this image: snow falling gently and a soft layer of fresh snow on the ground and on every surface, under cold winter light. Change nothing else in the scene.',
    tone: 'green',
  },
];
