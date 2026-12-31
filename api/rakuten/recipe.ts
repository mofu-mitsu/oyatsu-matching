// 置き場所の想定: oyatsu-matching リポジトリの api/rakuten/recipe.ts
// （既存 api/rakuten/search.ts と同じ Vercel プロジェクトに同居させる）
// 環境変数名は既存 search.ts と同じ。値はコードに書かない。
import type { VercelRequest, VercelResponse } from '@vercel/node';

const RAKUTEN_APP_ID = process.env.RAKUTEN_APP_ID || '';
const RAKUTEN_ACCESS_KEY = process.env.RAKUTEN_ACCESS_KEY || '';

const ALLOWED_ORIGINS = new Set([
  'https://mofu-mitsu.github.io',
  'https://oyatsu-matching.vercel.app',
]);

// 入力食材 → カテゴリ名の表記ゆれ（カテゴリ一覧APIの categoryName と突き合わせる）
export const SYNONYMS: Record<string, string[]> = {
  '鶏もも肉': ['鶏もも肉', '鶏肉'],
  '鶏むね肉': ['鶏むね肉', '鶏肉'],
  '豚肉': ['豚肉'],
  '牛肉': ['牛肉'],
  'ひき肉': ['ひき肉', '挽肉', 'ミンチ'],
  '玉ねぎ': ['玉ねぎ', 'たまねぎ'],
  'じゃがいも': ['じゃがいも'],
  'にんじん': ['にんじん', '人参'],
  'キャベツ': ['キャベツ'],
  '卵': ['卵', 'たまご'],
  '鮭': ['鮭', 'サーモン'],
  'さば': ['さば', '鯖'],
  'ツナ': ['ツナ'],
  'なす': ['なす', '茄子'],
  'ほうれん草': ['ほうれん草'],
  'ねぎ': ['ねぎ', '長ねぎ'],
  '豆腐': ['豆腐'],
  '大根': ['大根'],
  '白菜': ['白菜'],
  'もやし': ['もやし'],
  'きのこ': ['きのこ', 'しめじ', 'えのき', 'しいたけ'],
};

type Category = { categoryId: string; categoryName: string; level: 'large' | 'medium' | 'small' };

// categoryUrl 例: https://recipe.rakuten.co.jp/category/10-276-824/
// medium/small の categoryId 単体は親IDなしなので URL から完全IDを取る
export function fullCategoryId(c: any): string {
  const m = String(c?.categoryUrl || '').match(/category\/([\d-]+)/);
  return m ? m[1] : String(c?.categoryId ?? '');
}

export function flattenCategories(result: any): Category[] {
  const out: Category[] = [];
  for (const level of ['large', 'medium', 'small'] as const) {
    for (const c of result?.[level] ?? []) {
      out.push({ categoryId: fullCategoryId(c), categoryName: c.categoryName, level });
    }
  }
  return out;
}

// 食材ごとに、名前が一致するカテゴリを小→中→大の順で最大2件ずつ、全体で最大4件
export function pickCategories(categories: Category[], ingredients: string[]): Category[] {
  const picked: Category[] = [];
  const seen = new Set<string>();
  const levelRank = { small: 0, medium: 1, large: 2 };
  for (const ing of ingredients) {
    const names = SYNONYMS[ing] ?? [ing];
    const hits = categories
      .filter((c) => names.some((n) => c.categoryName === n || c.categoryName.includes(n)))
      .sort((a, b) => levelRank[a.level] - levelRank[b.level]);
    for (const hit of hits.slice(0, 2)) {
      if (!seen.has(hit.categoryId) && picked.length < 4) {
        seen.add(hit.categoryId);
        picked.push(hit);
      }
    }
  }
  return picked;
}

// recipeMaterial に入力食材が何個含まれるかで採点（完全一致モードは全含み必須）
export function scoreRecipes(recipes: any[], ingredients: string[], strict: boolean) {
  return recipes
    .map((r) => {
      const materials: string[] = r.recipeMaterial ?? [];
      const text = materials.join(' ');
      const matched = ingredients.filter((ing) =>
        (SYNONYMS[ing] ?? [ing]).some((n) => text.includes(n)),
      );
      return { ...r, matchedIngredients: matched, score: matched.length };
    })
    .filter((r) => (strict ? r.score === ingredients.length : r.score > 0))
    .sort((a, b) => b.score - a.score || (a.rank ?? 99) - (b.rank ?? 99));
}

async function rakutenGet(path: string, params: Record<string, string>) {
  const url = `https://openapi.rakuten.co.jp/recipems/api/Recipe/${path}/20170426?${new URLSearchParams({
    applicationId: RAKUTEN_APP_ID,
    accessKey: RAKUTEN_ACCESS_KEY,
    format: 'json',
    ...params,
  })}`;
  const headers: Record<string, string> = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    // 既存 search.ts と同じ Referer/Origin（楽天アプリの許可ドメインに合わせる）
    Referer: 'https://oyatsu-matching.vercel.app/',
    Origin: 'https://oyatsu-matching.vercel.app',
  };
  if (RAKUTEN_ACCESS_KEY) headers['accessKey'] = RAKUTEN_ACCESS_KEY;
  const res = await fetch(url, { headers });
  const data = await res.json().catch(() => null);
  if (!res.ok || data?.error) {
    const code = data?.error?.errorCode || data?.error || '';
    const desc = data?.error?.errorMessage || data?.error_description || '';
    throw new Error(`Rakuten Recipe API ${res.status} ${code} ${desc}`.trim());
  }
  return data;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const origin = req.headers.origin || '';
  if (ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') return res.status(204).end();

  const ingredients = String(req.query.ingredients || '')
    .split(/[\s,]+/)
    .filter(Boolean)
    .slice(0, 5);
  const strict = req.query.strict === '1';
  if (ingredients.length === 0) return res.status(400).json({ recipes: [], error: 'ingredients required' });
  if (!RAKUTEN_APP_ID || !RAKUTEN_ACCESS_KEY) {
    return res.status(200).json({ recipes: [], error: 'rakuten env not set' });
  }

  try {
    const list = await rakutenGet('CategoryList', {});
    const categories = pickCategories(flattenCategories(list.result), ingredients);
    const all: any[] = [];
    for (const cat of categories) {
      const ranking = await rakutenGet('CategoryRanking', { categoryId: cat.categoryId });
      for (const r of ranking.result ?? []) all.push({ ...r, categoryName: cat.categoryName });
      // 短時間の大量アクセス回避（既存 search.ts と同じ1秒間隔）
      await new Promise((r) => setTimeout(r, 1050));
    }
    const recipes = scoreRecipes(all, ingredients, strict).slice(0, 8).map((r) => ({
      recipeId: r.recipeId,
      title: r.recipeTitle,
      url: r.recipeUrl,
      imageUrl: r.mediumImageUrl || r.foodImageUrl || '',
      description: r.recipeDescription || '',
      materials: r.recipeMaterial ?? [],
      indication: r.recipeIndication || '',
      cost: r.recipeCost || '',
      nickname: r.nickname || '',
      rank: r.rank,
      categoryName: r.categoryName,
      matchedIngredients: r.matchedIngredients,
    }));
    // ランキングは日替わり程度なので CDN に1時間キャッシュさせる
    res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=86400');
    return res.status(200).json({ recipes, categoriesUsed: categories.map((c) => c.categoryName) });
  } catch (e) {
    console.error('楽天レシピAPIエラー', e);
    // フロント側は空配列なら手作りレシピにフォールバックする
    return res.status(200).json({ recipes: [], error: 'rakuten fetch failed', detail: e instanceof Error ? e.message : String(e) });
  }
}
