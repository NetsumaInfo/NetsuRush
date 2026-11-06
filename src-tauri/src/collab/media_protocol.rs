//! The `collab://` custom protocol that serves shared media to the webview.
//!
//! Stays in the app crate because it speaks `tauri::http`; the blob store it reads from lives in
//! `netsurush-collab`.

use netsurush_collab::blobs;
use tauri::http::HeaderValue;

const PROTOCOL_CHUNK: u64 = 8 * 1024 * 1024;

fn protocol_error(
    status: tauri::http::StatusCode,
    message: &str,
) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(status)
        .header(
            tauri::http::header::CONTENT_TYPE,
            "text/plain; charset=utf-8",
        )
        .body(message.as_bytes().to_vec())
        .expect("static protocol response")
}

fn renderer_origin(value: Option<&HeaderValue>) -> Result<Option<String>, ()> {
    let Some(origin) = value else {
        return Ok(None);
    };
    let origin = origin.to_str().map_err(|_| ())?;
    matches!(
        origin,
        "http://tauri.localhost"
            | "https://tauri.localhost"
            | "http://localhost:1420"
            | "http://127.0.0.1:1420"
    )
    .then(|| Some(origin.to_owned()))
    .ok_or(())
}

fn requested_range(value: Option<&HeaderValue>, total: u64) -> Option<(u64, u64)> {
    let value = value?.to_str().ok()?.strip_prefix("bytes=")?;
    if value.contains(',') || total == 0 {
        return None;
    }
    let (start, end) = value.split_once('-')?;
    if start.is_empty() {
        let suffix = end.parse::<u64>().ok()?.min(total).min(PROTOCOL_CHUNK);
        if suffix == 0 {
            return None;
        }
        return Some((total - suffix, total - 1));
    }
    let start = start.parse::<u64>().ok()?;
    if start >= total {
        return None;
    }
    let requested_end = if end.is_empty() {
        (start + PROTOCOL_CHUNK - 1).min(total - 1)
    } else {
        end.parse::<u64>().ok()?.min(total - 1)
    };
    let end = requested_end.min(start.saturating_add(PROTOCOL_CHUNK - 1));
    (end >= start).then_some((start, end))
}

/// Tranche servie quand le client n'a demandé AUCUNE plage.
///
/// Ne borner d'office n'a de sens que pour un lecteur qui sait réclamer la suite : un `<video>` le
/// fait, un `<img>` non — il émet une requête simple et prend le corps rendu pour le fichier entier.
/// Une image de plus de `PROTOCOL_CHUNK` arrivait donc tronquée, c'est-à-dire cassée ou figée sur
/// ses premières lignes, sans la moindre erreur.
fn default_range(mime: &str, total: u64) -> Option<(u64, u64)> {
    let streamable = mime.starts_with("video/") || mime.starts_with("audio/");
    // Un média temporel réclame la suite tout seul : on lui sert une première tranche. Une image,
    // non — elle prend le corps rendu pour le fichier entier — donc elle part entière tant qu'elle
    // tient dans la réponse. Au-delà, la borne revient : le processus d'interface ne construit pas
    // un tampon d'un gigaoctet, et une image de cette taille reste un cas pathologique.
    let cap = if streamable { PROTOCOL_CHUNK } else { blobs::MAX_INLINE_RESPONSE };
    (total > cap).then_some((0, cap.min(total) - 1))
}

/// Opaque media protocol. The URL contains only a project id and content hash; no filesystem path
/// ever crosses IPC. Project membership is enforced before iroh acquisition, and the protocol also
/// verifies that the currently open document references the requested hash.
pub fn protocol_response(request: tauri::http::Request<Vec<u8>>) -> tauri::http::Response<Vec<u8>> {
    let origin = match renderer_origin(request.headers().get(tauri::http::header::ORIGIN)) {
        Ok(origin) => origin,
        Err(()) => {
            return protocol_error(
                tauri::http::StatusCode::FORBIDDEN,
                "renderer origin is not allowed",
            )
        }
    };
    if request.method() != tauri::http::Method::GET && request.method() != tauri::http::Method::HEAD
    {
        return protocol_error(
            tauri::http::StatusCode::METHOD_NOT_ALLOWED,
            "method not allowed",
        );
    }
    let segments: Vec<&str> = request.uri().path().trim_matches('/').split('/').collect();
    if segments.len() != 2 {
        return protocol_error(tauri::http::StatusCode::BAD_REQUEST, "malformed media URL");
    }
    let project_id = match netsurush_collab::ids::ProjectId::parse(segments[0]) {
        Ok(value) => value,
        Err(_) => {
            return protocol_error(tauri::http::StatusCode::BAD_REQUEST, "malformed project id")
        }
    };
    let hash = segments[1];
    let authorised = netsurush_collab::doc::open_media_hashes(project_id.as_str())
        .map(|hashes| hashes.is_some_and(|hashes| hashes.contains(hash)))
        .unwrap_or(false);
    if !authorised {
        return protocol_error(
            tauri::http::StatusCode::FORBIDDEN,
            "media is not part of this project",
        );
    }
    let info = match blobs::manifest(hash) {
        Ok(value) => value,
        Err(_) => {
            return protocol_error(tauri::http::StatusCode::NOT_FOUND, "media is unavailable")
        }
    };
    let total = match blobs::size_of(hash) {
        Ok(value) if value == info.size => value,
        _ => return protocol_error(tauri::http::StatusCode::NOT_FOUND, "media is incomplete"),
    };
    let explicit_range = request.headers().get(tauri::http::header::RANGE);
    // Sans en-tête `Range`, servir d'office une première tranche n'a de sens que pour un lecteur
    // qui sait RÉCLAMER LA SUITE : un `<video>` le fait, un `<img>` non — il émet une requête
    // simple et prend le corps qu'on lui donne pour le fichier entier. Une image de plus de 8 Mio
    // arrivait donc tronquée à 8 Mio, c'est-à-dire cassée ou figée sur ses premières lignes, sans
    // la moindre erreur. La borne ne s'applique plus qu'aux médias temporels.
    let range = requested_range(explicit_range, total)
        .or_else(|| default_range(&info.mime, total));
    let (start, end, status) = match range {
        Some((start, end)) => (start, end, tauri::http::StatusCode::PARTIAL_CONTENT),
        None => (0, total.saturating_sub(1), tauri::http::StatusCode::OK),
    };
    let body = if request.method() == tauri::http::Method::HEAD || total == 0 {
        Vec::new()
    } else {
        match blobs::read_at(hash, start, (end - start + 1) as usize) {
            Ok(value) => value,
            Err(_) => {
                return protocol_error(tauri::http::StatusCode::NOT_FOUND, "media is unavailable")
            }
        }
    };
    let content_length = if total == 0 { 0 } else { end - start + 1 };
    let mut response = tauri::http::Response::builder()
        .status(status)
        .header(tauri::http::header::CONTENT_TYPE, info.mime)
        .header(tauri::http::header::ACCEPT_RANGES, "bytes")
        .header(
            tauri::http::header::CONTENT_LENGTH,
            content_length.to_string(),
        );
    if let Some(origin) = origin {
        response = response.header(tauri::http::header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    }
    if status == tauri::http::StatusCode::PARTIAL_CONTENT {
        response = response.header(
            tauri::http::header::CONTENT_RANGE,
            format!("bytes {start}-{end}/{total}"),
        );
    }
    response.body(body).expect("validated protocol response")
}

#[cfg(test)]
mod tests {
    use super::{default_range, renderer_origin, requested_range, PROTOCOL_CHUNK};
    use netsurush_collab::blobs::MAX_INLINE_RESPONSE;
    use tauri::http::HeaderValue;

    #[test]
    fn range_parser_rejects_zero_suffix_and_bounds_large_ranges() {
        let zero = HeaderValue::from_static("bytes=-0");
        assert_eq!(requested_range(Some(&zero), 100), None);
        let suffix = HeaderValue::from_static("bytes=-10");
        assert_eq!(requested_range(Some(&suffix), 100), Some((90, 99)));
        let open = HeaderValue::from_static("bytes=2-");
        assert_eq!(
            requested_range(Some(&open), PROTOCOL_CHUNK * 2),
            Some((2, PROTOCOL_CHUNK + 1))
        );
    }

    #[test]
    fn an_image_larger_than_a_chunk_is_served_whole() {
        // Un `<img>` n'envoie pas de `Range` et ne sait pas en redemander : lui rendre une première
        // tranche revient à lui livrer un fichier tronqué, sans erreur. Seuls les médias temporels,
        // qui réclament la suite d'eux-mêmes, sont bornés d'office.
        let big = PROTOCOL_CHUNK * 3;
        assert_eq!(default_range("image/gif", big), None);
        assert_eq!(default_range("image/png", big), None);
        assert_eq!(default_range("application/pdf", big), None);
        // Passé le plafond de réponse, la borne revient même pour une image : le corps annoncé doit
        // rester un corps que ce processus sait construire.
        assert_eq!(
            default_range("image/png", MAX_INLINE_RESPONSE * 2),
            Some((0, MAX_INLINE_RESPONSE - 1))
        );
        assert_eq!(
            default_range("video/mp4", big),
            Some((0, PROTOCOL_CHUNK - 1))
        );
        // Sous la borne, personne n'est tronqué de toute façon.
        assert_eq!(default_range("video/mp4", 1024), None);
    }

    #[test]
    fn media_protocol_never_grants_cross_origin_cors() {
        let trusted = HeaderValue::from_static("http://tauri.localhost");
        let development = HeaderValue::from_static("http://localhost:1420");
        let attacker = HeaderValue::from_static("https://attacker.invalid");
        assert!(renderer_origin(Some(&trusted)).is_ok());
        assert!(renderer_origin(Some(&development)).is_ok());
        assert!(renderer_origin(Some(&attacker)).is_err());
    }
}
