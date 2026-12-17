import fs from 'fs/promises';
import sharp from 'sharp';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegInstaller from 'ffmpeg-static';
import { tgsEngine } from './tgs-engine.js';
import { watermarkEnabled, watermarkPngPath, watermarkComplexFilter, fitFilter, buildStaticCanvas } from './watermark.js';
// ضبط مسار ffmpeg تلقائياً
const ffmpegPath = ffmpegInstaller?.default || ffmpegInstaller;
if (typeof ffmpegPath === 'string') {
    ffmpeg.setFfmpegPath(ffmpegPath);
}
/**
 * تحويل الاستكر الثابت (WebP / PNG) إلى معايير واتساب بسرعة فائقة:
 * - الأبعاد: 512×512 بكسل (مع حواف شفافة للحفاظ على النسبة الأصلية)
 * - الحجم: أقل من 100 كيلوبايت
 * - الصيغة: WebP
 */
export async function convertStaticSticker(inputPath, outputPath) {
    const useWm = watermarkEnabled();
    // التحقق أولاً إذا كان الملف جاهزاً ومطابقاً للشروط لتوفير وقت المعالجة
    // (يُتخطّى عندما تكون العلامة مفعّلة لأن الصورة تحتاج إعادة بناء مع الشريط)
    if (!useWm) {
        try {
            const stats = await fs.stat(inputPath);
            if (stats.size <= 96 * 1024 && inputPath.endsWith('.webp')) {
                const meta = await sharp(inputPath).metadata();
                if (meta.width === 512 && meta.height === 512 && meta.format === 'webp') {
                    await fs.copyFile(inputPath, outputPath);
                    return outputPath;
                }
            }
        }
        catch (_) { }
    }
    const encode = async (quality) => {
        const canvas = await buildStaticCanvas(inputPath);
        return canvas.webp({ quality, effort: 1 }).toBuffer();
    };
    let buffer = await encode(80);
    if (buffer.length > 98 * 1024) {
        buffer = await encode(60);
    }
    await fs.writeFile(outputPath, buffer);
    return outputPath;
}
/**
 * تحويل استكر الفيديو (WebM VP9) إلى استكر متحرك لواتساب بسرعة فائقة:
 * - الأبعاد: 512×512 بكسل
 * - المدة: 3 ثواني كحد أقصى
 * - معدل الإطارات: 14 إطار في الثانية
 * - التكرار: لا نهائي (loop 0)
 * - الحجم: أقل من 500 كيلوبايت
 */
export async function convertVideoSticker(inputPath, outputPath) {
    const wmPath = await watermarkPngPath();
    const render = (outPath, opts) => new Promise((resolve, reject) => {
        const cmd = ffmpeg(inputPath).setDuration(3);
        const outputOptions = [
            '-vcodec libwebp',
            '-pix_fmt yuva420p',
            '-lossless 0',
            `-compression_level ${opts.compression}`,
            `-q:v ${opts.q}`,
            '-loop 0',
            '-an',
            '-threads 0'
        ];
        if (wmPath) {
            // الإطار في مساحة 512×462 والباقي شفاف، والعلامة داخل الشريط المضاف
            cmd.input(wmPath);
            cmd.complexFilter(watermarkComplexFilter(opts.fps, opts.contentScale), 'out');
        }
        else {
            outputOptions.unshift(`-vf fps=${opts.fps},${fitFilter(opts.contentScale)}`);
        }
        cmd
            .outputOptions(outputOptions)
            .save(outPath)
            .on('end', () => resolve())
            .on('error', (err) => reject(new Error(`فشل تحويل استكر الفيديو: ${err.message}`)));
    });
    await render(outputPath, { fps: 14, q: 40, compression: 1 });
    const stats = await fs.stat(outputPath);
    if (stats.size > 480 * 1024) {
        const compressedPath = outputPath.replace('.webp', '_comp.webp');
        try {
            await render(compressedPath, { fps: 12, q: 25, compression: 2, contentScale: 384 });
            await fs.rename(compressedPath, outputPath);
        }
        catch (_) {
            // نبقى على النسخة الأولى إذا فشلت خطوة الضغط
        }
    }
    return outputPath;
}
/**
 * إنشاء ملصق فيديو (.webm / VP9) من نفس المصدر ليظهر متحركاً داخل تليجرام.
 * تيليجرام لا يشغّل ملفات .webp المرسلة كمستند، فيعرض أول إطار فقط.
 * حدود ملصق الفيديو في تيليجرام: 512×512، حتى 3 ثوانٍ، حتى 30 إطار/ثانية، أقل من 512 كيلوبايت.
 */
export async function convertVideoStickerWebm(inputPath, outputPath) {
    const wmPath = await watermarkPngPath();
    const attempt = (crf, fps) => new Promise((resolve, reject) => {
        const cmd = ffmpeg(inputPath).setDuration(3);
        const outputOptions = [
            '-c:v libvpx-vp9',
            '-pix_fmt yuva420p',
            '-b:v 0',
            `-crf ${crf}`,
            '-auto-alt-ref 0',
            '-an',
            '-threads 0'
        ];
        if (wmPath) {
            cmd.input(wmPath);
            cmd.complexFilter(watermarkComplexFilter(fps), 'out');
        }
        else {
            outputOptions.unshift(`-vf fps=${fps},${fitFilter()}`);
        }
        cmd
            .outputOptions(outputOptions)
            .save(outputPath)
            .on('end', () => resolve())
            .on('error', (err) => reject(new Error(err.message)));
    });
    await attempt(40, 30);
    const size = (await fs.stat(outputPath)).size;
    if (size > 500 * 1024) {
        await attempt(52, 24);
    }
    return outputPath;
}
/**
 * تحويل صورة WebP متحركة إلى استكر متحرك متوافق مع واتساب.
 * ffmpeg لا يفك ترميز WebP المتحرك، لذلك نستخدم sharp مع animated: true،
 * ونحدّ المدة إلى ~3 ثوانٍ (42 إطاراً بسرعة 14 إطار/ثانية) ونضبط الحجم تدريجياً.
 */
export async function convertAnimatedWebp(inputPath, outputPath) {
    const meta = await sharp(inputPath, { animated: true }).metadata();
    const totalPages = meta.pages || 1;
    const pages = Math.min(totalPages, 42);
    const ladder = [70, 55, 40, 30, 20];
    let lastBuffer = null;
    for (const quality of ladder) {
        const buffer = await sharp(inputPath, { animated: true, pages })
            .resize(512, 512, {
            fit: 'contain',
            background: { r: 0, g: 0, b: 0, alpha: 0 }
        })
            .webp({ quality, effort: 1 })
            .toBuffer();
        lastBuffer = buffer;
        if (buffer.length <= 480 * 1024) {
            await fs.writeFile(outputPath, buffer);
            return outputPath;
        }
    }
    const buffer = await sharp(inputPath, { animated: true, pages })
        .resize(384, 384, {
        fit: 'contain',
        background: { r: 0, g: 0, b: 0, alpha: 0 }
    })
        .extend({ top: 64, bottom: 64, left: 64, right: 64, background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .webp({ quality: 20, effort: 1 })
        .toBuffer();
    await fs.writeFile(outputPath, buffer.length < (lastBuffer?.length || Infinity) ? buffer : lastBuffer);
    return outputPath;
}
/**
 * تحويل الاستكر المتحرك بصيغة TGS (Lottie vector) عبر محرك TgsEngine فائق السرعة
 */
export async function convertTgsSticker(inputPath, outputPath) {
    return await tgsEngine.convertTgs(inputPath, outputPath);
}
/**
 * دالة التحويل العامة التي تتعرف على النوع وتنفذ المناسب
 */
export async function convertSticker(inputPath, outputPath, type) {
    switch (type) {
        case 'static':
            return await convertStaticSticker(inputPath, outputPath);
        case 'video':
            return await convertVideoSticker(inputPath, outputPath);
        case 'animated':
            return await convertTgsSticker(inputPath, outputPath);
        default:
            return await convertStaticSticker(inputPath, outputPath);
    }
}
