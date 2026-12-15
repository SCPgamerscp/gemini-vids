export interface VideoTemplate {
  id: string;
  name: string;
  nameEn: string;
  category: string;
  aspect: "landscape" | "portrait";
  durationHint: string;
  freePlanFriendly: boolean;
  description: string;
  quotaNotes: string;
  recommendedTools: string[];
  geminiPromptExample: string;
  sceneBlueprint: Array<{
    order: number;
    role: string;
    durationSec: number;
    notes: string;
  }>;
}

export const VIDEO_TEMPLATES: VideoTemplate[] = [
  {
    id: "explainer_corner",
    name: "ワイプ付き解説動画 (16:9)",
    nameEn: "Corner Presenter Explainer",
    category: "解説・YouTube",
    aspect: "landscape",
    durationHint: "約30〜60秒",
    freePlanFriendly: true,
    description:
      "冒頭はアバターがフル画面で導入を話し、途中から右下の丸ワイプに移動して背景AI映像を解説する定番フォーマット。Googleの右下透かしもワイプで自然に隠せます。",
    quotaNotes: "AIクリップ 10〜15秒 + アバター動画 1本（無料プランでも作成可能。BGM追加のみ Google AI Pro 推奨）",
    recommendedTools: [
      "vids_plan",
      "vids_new_video",
      "vids_avatars",
      "vids_generate_clip",
      "vids_avatar",
      "vids_corner_presenter",
      "vids_captions",
      "vids_export",
    ],
    geminiPromptExample:
      "Google Vids で「ワイプ付き解説動画」テンプレートを使って、テーマは「AIエージェントの仕組み」で約30秒の動画を作りたいです。まず私のVidsプラン枠を確認して、構成と編集プランを提案してください。私が承認するまで動画生成は実行しないでください。",
    sceneBlueprint: [
      { order: 1, role: "オープニング（アバター全画面）", durationSec: 5, notes: "視聴者の興味を引く結論・フック" },
      { order: 2, role: "本編解説（右下丸ワイプ＋背景映像）", durationSec: 20, notes: "vids_corner_presenter で自動レイアウト" },
      { order: 3, role: "まとめ＋字幕＋書き出し", durationSec: 5, notes: "スタイル付き字幕を付与してMP4書き出し" },
    ],
  },
  {
    id: "short_vertical",
    name: "ショート動画 (9:16 縦型)",
    nameEn: "Vertical Short / Reels / TikTok",
    category: "SNS・ショート",
    aspect: "portrait",
    durationHint: "約15〜30秒",
    freePlanFriendly: true,
    description:
      "スマホ視聴に最適化した縦型 9:16 のショート動画。インパクトのあるAI映像クリップ＋Gemini TTSナレーション＋強調字幕でテンポよく仕上げます。",
    quotaNotes: "AIクリップ 10〜15秒 × 1〜2本 + ナレーション（無料プラン対応）",
    recommendedTools: [
      "vids_plan",
      "vids_new_video",
      "vids_voices",
      "vids_generate_clip",
      "vids_insert_clip",
      "vids_voiceover",
      "vids_captions",
      "vids_export",
    ],
    geminiPromptExample:
      "Google Vids で「ショート動画 (9:16)」テンプレートを使って、テーマは「今日から使える時短AIワザ3選」で20秒の縦型動画を作りたいです。まずプラン確認と編集案（台本・シーン構成・消費枠）を提案してください。",
    sceneBlueprint: [
      { order: 1, role: "フック（最初の3秒）", durationSec: 5, notes: "縦型AIクリップで視覚的インパクト" },
      { order: 2, role: "ポイント解説", durationSec: 12, notes: "ナレーションと同期したテンポ良い映像" },
      { order: 3, role: "CTA・締め", durationSec: 3, notes: "強調字幕（yellow emphasis 等）で保存を促す" },
    ],
  },
  {
    id: "product_demo",
    name: "プロダクト・サービス紹介動画 (16:9)",
    nameEn: "Product / App Showcase",
    category: "ビジネス・PR",
    aspect: "landscape",
    durationHint: "約45〜60秒",
    freePlanFriendly: false,
    description:
      "課題提起 → サービス紹介 → メリットまとめの3部構成。ナレーション＋BGM自動ダッキング＋字幕まで一気通貫で自動編集します。",
    quotaNotes: "AIクリップ 20〜30秒 + ナレーション + BGM（BGMは Google AI Pro 以上で利用可能）",
    recommendedTools: [
      "vids_plan",
      "vids_new_video",
      "vids_generate_clip",
      "vids_insert_clip",
      "vids_voiceover",
      "vids_music",
      "vids_sound",
      "vids_captions",
      "vids_export",
    ],
    geminiPromptExample:
      "Google Vids で「プロダクト紹介動画」テンプレートを使い、新アプリのPR動画を45秒で作りたいです。課題→解決策→導入メリットの構成で、BGMダッキングと字幕付きの編集プランをまず提案してください。",
    sceneBlueprint: [
      { order: 1, role: "課題提起", durationSec: 10, notes: "視聴者が共感する悩みシーン" },
      { order: 2, role: "解決策・デモ映像", durationSec: 25, notes: "AIクリップまたは手元素材の挿入" },
      { order: 3, role: "まとめ・BGMフェードアウト", durationSec: 10, notes: "BGM ducking=background + fade_out" },
    ],
  },
  {
    id: "cinematic_story",
    name: "シネマティック連続カット動画 (16:9)",
    nameEn: "Continuous AI Short Film",
    category: "ストーリー・創作",
    aspect: "landscape",
    durationHint: "約25〜60秒",
    freePlanFriendly: false,
    description:
      "vids-mcp の強みである Extend 連結（vids_extend_clip）を使い、同一キャラクター・照明・音響を保ったまま1本のシームレスな長回し映像を生成します。",
    quotaNotes: "AIクリップ 15秒 + Extend 10秒 × N回（25秒超の延長には Google AI Pro が必要）",
    recommendedTools: [
      "vids_plan",
      "vids_new_video",
      "vids_prepare_clip",
      "vids_generate_clip",
      "vids_extend_clip",
      "vids_insert_clip",
      "vids_music",
      "vids_export",
    ],
    geminiPromptExample:
      "Google Vids で「シネマティック連続カット動画」テンプレートを使って、25〜40秒のショートストーリー映像を作りたいです。まずストーリー案を3つ提案して、選んだ案で詳細編集プランを作ってください。",
    sceneBlueprint: [
      { order: 1, role: "導入ショット（10〜15秒）", durationSec: 15, notes: "vids_generate_clip で世界観と人物を確立" },
      { order: 2, role: "展開ショット（Extend連結）", durationSec: 10, notes: "vids_extend_clip でシームレスに継続" },
      { order: 3, role: "クライマックス＆書き出し", durationSec: 10, notes: "必要に応じて再ExtendしMP4書き出し" },
    ],
  },
  {
    id: "voiceover_narrated",
    name: "ナレーション重視・省枠解説動画 (16:9)",
    nameEn: "Quota-Saver Voiceover Video",
    category: "無料プラン向け・教育",
    aspect: "landscape",
    durationHint: "約30〜90秒",
    freePlanFriendly: true,
    description:
      "AI動画の消費枠を最小限（10〜15秒）に抑えつつ、Gemini TTS の高品質ナレーションと字幕でしっかり伝わる解説動画を作成します。無料Googleアカウントに最適。",
    quotaNotes: "AIクリップ 10秒のみ + ナレーション（無料枠60秒/月を温存可能）",
    recommendedTools: [
      "vids_plan",
      "vids_new_video",
      "vids_voices",
      "vids_generate_clip",
      "vids_insert_clip",
      "vids_voiceover",
      "vids_captions",
      "vids_export",
    ],
    geminiPromptExample:
      "無料枠を節約しながら、Google Vids の「ナレーション重視・省枠解説動画」テンプレートで解説動画を作りたいです。テーマは「量子コンピュータの基本」で、まず構成と消費枠の見積もりを提案してください。",
    sceneBlueprint: [
      { order: 1, role: "キービジュアルAIクリップ", durationSec: 10, notes: "象徴的な1カットのみ生成して枠を節約" },
      { order: 2, role: "Gemini TTSナレーション収録", durationSec: 30, notes: "vids_voiceover で自然な日本語/英語音声" },
      { order: 3, role: "自動字幕＋書き出し", durationSec: 5, notes: "vids_captions で自動文字起こし字幕を追加" },
    ],
  },
];

export function getTemplateById(id: string): VideoTemplate | undefined {
  return VIDEO_TEMPLATES.find((t) => t.id === id);
}
