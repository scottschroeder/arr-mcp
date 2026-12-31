import { fenceText, stripDangerous } from '../core/fence.ts';
import type { ServiceHttp } from '../core/http.ts';
import { logger } from '../core/logger.ts';
import type { FileDetails, FileFormats } from './types.ts';

/** What the *arr services write into `mediaInfo`: slash-joined ISO language
 *  names and probe metadata taken off the file itself. */
type RawMediaInfo = {
    audioLanguages?: string | null;
    audioStreamCount?: number;
    runTime?: string | null;
    subtitles?: string | null;
};

/** Long enough for a file carrying every dub anyone ships; short enough that
 *  one hostile container's language tag cannot cost the whole budget. */
const MAX_LENGTH = 200;

/** Strict allowlist for ISO/BCP-47 language tokens emitted outside a fence. */
const LANGUAGE_TAG = /^[A-Za-z0-9_-]{1,20}$/;

/** Strict duration shape (`mm:ss`, `h:mm:ss`, or `d.hh:mm:ss`) emitted outside a fence. */
const DURATION = /^(?:\d{1,4}\.)?\d{1,2}:\d{2}(?::\d{2})?$/;

/**
 * Not fenced, unlike the free text beside it. These values exist to be matched
 * ("does it have an `eng` track") and a boundary marker wrapped around them
 * would make their one job harder than reading the release name they replace.
 * They still come off a file nobody vetted, so dangerous code points are
 * stripped and each slash-separated token must match `LANGUAGE_TAG`.
 *
 * Deduplicated, because the *arrs write one entry per track: a live Radarr
 * answered `eng/eng/eng/eng/eng/eng` for a film with six English audio tracks,
 * and `eng/eng` for normal plus SDH subtitles. First-seen order is kept, so
 * the primary track stays first.
 */
function readLanguageList(raw: string | null | undefined): string | undefined {
    if (typeof raw !== 'string') return undefined;

    const seen = new Set(
        stripDangerous(raw)
            .split('/')
            .map(part => part.trim())
            .filter(part => LANGUAGE_TAG.test(part))
    );

    const joined = [...seen].join('/').slice(0, MAX_LENGTH);
    return joined === '' ? undefined : joined;
}

export function readAudioLanguages(info: RawMediaInfo | null | undefined): string | undefined {
    return readLanguageList(info?.audioLanguages);
}

function readRunTime(info: RawMediaInfo | null | undefined): string | undefined {
    const raw = info?.runTime;
    if (typeof raw !== 'string') return undefined;

    const clean = stripDangerous(raw).trim();
    return DURATION.test(clean) ? clean : undefined;
}

/** The custom format fields every *arr puts on a file or candidate release. */
export type RawFileFormats = { customFormats?: { name?: string | null }[] | null; customFormatScore?: number };

/**
 * The custom formats a file or candidate release matches and the score they
 * add up to. One fenced string rather than a list: a file or release can match
 * a dozen formats, and a fence around each name would cost more than the names.
 * No formats is absent, but a score of 0 is kept, because it is what a
 * profile's limits are compared with.
 */
export function readFileFormats(service: string, file: RawFileFormats | null | undefined): FileFormats {
    if (file === undefined || file === null) return {};
    const names = (file.customFormats ?? []).map(f => f.name ?? '').filter(name => name !== '');
    return {
        ...(names.length === 0 ? {} : { customFormats: fenceText(names.join(', '), { service, field: 'customFormats' }) }),
        ...(typeof file.customFormatScore === 'number' ? { customFormatScore: file.customFormatScore } : {})
    };
}

/** The file-level fields every *arr puts on a movie or episode file. */
export type RawFileDetails = RawFileFormats & {
    dateAdded?: string | null;
    size?: number;
    quality?: { quality?: { name?: string | null } | null } | null;
    qualityCutoffNotMet?: boolean;
    mediaInfo?: RawMediaInfo | null;
};

/**
 * The file metadata exposed at `detail: "full"`. No formats is absent, but a
 * score of 0 and `qualityCutoffNotMet: false` are kept, because both are real
 * answers rather than missing data.
 */
export function readFileDetails(service: string, file: RawFileDetails | null | undefined): FileDetails {
    if (file === undefined || file === null) return {};
    const runTime = readRunTime(file.mediaInfo);
    const subtitles = readLanguageList(file.mediaInfo?.subtitles);
    return {
        ...readFileFormats(service, file),
        ...(typeof file.dateAdded === 'string' && file.dateAdded !== '' ? { dateAdded: file.dateAdded } : {}),
        ...(typeof file.qualityCutoffNotMet === 'boolean' ? { qualityCutoffNotMet: file.qualityCutoffNotMet } : {}),
        ...(runTime === undefined ? {} : { runTime }),
        ...(subtitles === undefined ? {} : { subtitles }),
        ...(typeof file.mediaInfo?.audioStreamCount === 'number' ? { audioStreamCount: file.mediaInfo.audioStreamCount } : {})
    };
}

type RawFile = { id?: number } & RawFileDetails;

/** What an episode row takes from its file. */
type EpisodeFileFacts = { audioLanguages?: string; sizeBytes?: number; quality?: string } & FileDetails;

type EpisodeFileRead = {
    files: Map<number, EpisodeFileFacts>;
    /** True when the `/episodefile` request failed or returned an unexpected
     *  shape, so callers can distinguish a failed read from episodes that
     *  genuinely have no media info. */
    degraded: boolean;
};

/**
 * `episodeFileId` -> the file's audio languages, for one series, and with
 * `includeFileDetails` its full file metadata (import date, size, quality,
 * cutoff flag, runtime, subtitles, audio stream count and custom formats).
 *
 * A second read, because `/api/v3/episode` carries no `mediaInfo` and the
 * episode rows are where the answer is wanted. It degrades rather than throws
 * so losing the file read does not turn a good episode list into "no such
 * series", and reports `degraded: true` so the caller surfaces the gap instead
 * of silently answering as if no episode had file metadata.
 */
export async function fileFactsById(
    http: ServiceHttp,
    service: string,
    seriesId: string,
    includeFileDetails: boolean
): Promise<EpisodeFileRead> {
    const found = new Map<number, EpisodeFileFacts>();

    try {
        const files = await http.get<RawFile[]>(`${http.apiRoot}/episodefile?seriesId=${encodeURIComponent(seriesId)}`);
        if (!Array.isArray(files)) {
            logger.warn({ service, seriesId }, 'episode file read returned non-array; answering without episode file metadata');
            return { files: found, degraded: true };
        }

        for (const file of files) {
            if (typeof file.id !== 'number') continue;
            const languages = readAudioLanguages(file.mediaInfo);
            const quality = file.quality?.quality?.name;
            found.set(file.id, {
                ...(languages === undefined ? {} : { audioLanguages: languages }),
                ...(includeFileDetails
                    ? {
                          ...readFileDetails(service, file),
                          ...(typeof file.size === 'number' ? { sizeBytes: file.size } : {}),
                          ...(typeof quality === 'string' && quality !== '' ? { quality } : {})
                      }
                    : {})
            });
        }
        return { files: found, degraded: false };
    } catch (err) {
        logger.warn({ service, err }, 'episode file read failed; answering without episode file metadata');
        return { files: found, degraded: true };
    }
}
