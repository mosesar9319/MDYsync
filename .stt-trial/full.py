"""Temporary: transcribes one clip with one free speech model (no paid service, no key)."""
import json, os, subprocess, sys, time
engine, vid, piece = sys.argv[1:4]
piece = int(piece)
whole = json.load(open('.stt-trial/full.json'))[vid]
# A piece with 3 s either side; a word belongs to the piece it begins in.
own = (piece * whole['step'], (piece + 1) * whole['step'] if piece + 1 < whole['pieces'] else 1e9)
begin = max(0, own[0] - 3)
clip = {'url': whole['url'], 'refs': whole['refs'], 'start': begin, 'dur': (piece + 1) * whole['step'] + 3 - begin}
wav = f'{vid}.wav'
subprocess.run(['curl', '-sSfL', '-A', 'Mozilla/5.0', '-o', 'a.mp3', clip['url']], check=True)
subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-ss', str(clip['start']), '-t', str(clip['dur']), '-i', 'a.mp3',
                '-ac', '1', '-ar', '16000', wav], check=True)
os.makedirs('out', exist_ok=True)
from huggingface_hub import hf_hub_download, snapshot_download
if engine == 'daf':
    model = hf_hub_download('Ceshlomo/whisper-large-v3-turbo-daf-yomi-ggml', 'ggml-whisper-large-v3-turbo-daf-yomi-q5_0.bin')
    t = time.time()
    subprocess.run(['whisper.cpp/build/bin/whisper-cli', '-m', model, '-f', wav, '-l', 'he', '-t', '4', '-ml', '1', '-sow',
                    '-mc', '0', '-oj', '-of', 'o', '-np'], check=True, stdout=subprocess.DEVNULL)
    rows = json.loads(open('o.json', encoding='utf-8', errors='replace').read())['transcription']
    words = [[r['text'].strip(), r['offsets']['from'] / 1000, r['offsets']['to'] / 1000] for r in rows if r['text'].strip()]
else:
    sys.path.insert(0, 'MDYsync/tools/caption-sync')
    import voice_align as va
    canon, _ = va.load_canonical(clip['refs'], '.')
    from faster_whisper import WhisperModel
    name = engine.split('-hot')[0]
    if name == 'torah':
        path = snapshot_download('shimonkolodny/whisper-torah', allow_patterns=['Transliterated/Legacy/whisper-torah-eng/ct2-int8/*'])
        path += '/Transliterated/Legacy/whisper-torah-eng/ct2-int8'
    else:
        path = {'ivritturbo': 'ivrit-ai/whisper-large-v3-turbo-ct2', 'ivritlarge': 'ivrit-ai/whisper-large-v3-ct2',
                'stockturbo': 'large-v3-turbo', 'medium': 'medium'}[name]
    model = WhisperModel(path, device='cpu', compute_type='int8', cpu_threads=4)
    t = time.time()
    options = dict(word_timestamps=True, vad_filter=True, condition_on_previous_text=False, beam_size=5,
                   language='en' if name == 'torah' else 'he')
    if engine.endswith('-hot'):
        options['hotwords'] = va.build_keyterm_prompt(canon)
    segments, _ = model.transcribe(wav, **options)
    words = [[w.word.strip(), round(float(w.start), 3), round(float(w.end), 3)] for s in segments for w in s.words or []]
took = time.time() - t
words = [[w, a + begin, b + begin] for w, a, b in words if own[0] <= a + begin < own[1]]
json.dump({'words': words, 'seconds': clip['dur'], 'took': took}, open(f'out/{engine}-{vid}-{piece}.json', 'w'), ensure_ascii=False)
print(engine, vid, len(words), 'words', round(took), 's')
